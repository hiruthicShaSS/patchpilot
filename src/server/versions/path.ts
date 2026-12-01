/**
 * Required upgrade stops. Some applications refuse to skip versions: Nextcloud upgrades one major at a
 * time, MongoDB through every release series, MySQL 5.7 only to 8.0 and 8.0 to 8.4, GitLab through its
 * published "required stops". Going straight to the target breaks them, so the plan must hop.
 */
import { compareNums, parseTag, shapeKey, type TagVersion } from "./semver.js";
import { getCached, putCached } from "../db.js";
import { log } from "../log.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface UpgradePath {
  /** Intermediate tags, oldest first (excluding the current tag and the target). */
  via: string[];
  why: string;
  /** Where the rule comes from (shown as a source and used as citation evidence). */
  source: string;
}

interface Rule {
  why: string;
  source: string;
  /** Version series that must each be visited, as [major] or [major, minor] prefixes, oldest first. */
  series(tags: TagVersion[], fetchImpl: FetchLike): Promise<number[][]>;
}

/** Each major version that exists in the registry is a stop. */
const everyMajor = async (tags: TagVersion[]) => [...new Set(tags.map((t) => t.nums[0]!))].sort((a, b) => a - b).map((m) => [m]);
/** A fixed list of series, then every major after it. */
const fixedSeries = (list: number[][]) => async (tags: TagVersion[]) => {
  const last = list.at(-1)!;
  const laterMajors = [...new Set(tags.map((t) => t.nums[0]!))].filter((m) => m > last[0]!).sort((a, b) => a - b).map((m) => [m]);
  return [...list, ...laterMajors];
};

/** GitLab's required stops, from the file GitLab maintains for its own upgrade path tool. */
async function gitlabStops(_tags: TagVersion[], fetchImpl: FetchLike): Promise<number[][]> {
  const hit = getCached<number[][]>("gitlab-upgrade-path", 24 * 7);
  if (hit) return hit;
  const res = await fetchImpl("https://gitlab.com/gitlab-org/gitlab/-/raw/master/config/upgrade_path.yml", { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`GitLab upgrade path returned ${res.status}`);
  const text = await res.text();
  const stops: number[][] = [];
  let major: number | null = null;
  for (const line of text.split("\n")) {
    const ma = /major:\s*(\d+)/.exec(line);
    const mi = /minor:\s*(\d+)/.exec(line);
    if (ma) major = Number(ma[1]);
    if (mi && major !== null) {
      stops.push([major, Number(mi[1])]);
      major = null;
    }
  }
  if (!stops.length) throw new Error("Could not read GitLab's upgrade path");
  putCached("gitlab-upgrade-path", stops);
  return stops;
}

const RULES: Record<string, Rule> = {
  nextcloud: {
    why: "Nextcloud can only be upgraded one major version at a time.",
    source: "https://docs.nextcloud.com/server/latest/admin_manual/maintenance/upgrade.html",
    series: everyMajor,
  },
  mongo: {
    why: "MongoDB must be upgraded through each release series in turn (for example 4.4 → 5.0 → 6.0 → 7.0).",
    source: "https://www.mongodb.com/docs/manual/release-notes/",
    series: fixedSeries([[3, 6], [4, 0], [4, 2], [4, 4], [5, 0], [6, 0], [7, 0], [8, 0]]),
  },
  mysql: {
    why: "MySQL upgrades go 5.7 → 8.0 → 8.4 LTS; skipping a series is not supported.",
    source: "https://dev.mysql.com/doc/refman/8.4/en/upgrade-paths.html",
    series: fixedSeries([[5, 7], [8, 0], [8, 4]]),
  },
  gitlab: {
    why: "GitLab requires stopping at each of its required upgrade stops and letting background migrations finish.",
    source: "https://docs.gitlab.com/update/upgrade_paths/",
    series: gitlabStops,
  },
};

export function ruleFor(repository: string): Rule | null {
  const r = repository.replace(/^library\//, "").toLowerCase();
  if (r === "nextcloud") return RULES.nextcloud!;
  if (r === "mongo" || r === "mongodb/mongodb-community-server") return RULES.mongo!;
  if (r === "mysql" || r === "mysql/mysql-server") return RULES.mysql!;
  if (r === "gitlab/gitlab-ce" || r === "gitlab/gitlab-ee") return RULES.gitlab!;
  return null;
}

const startsWith = (nums: number[], prefix: number[]) => prefix.every((p, i) => nums[i] === p);

/**
 * The stops between `from` and `to` for this image, using only tags that exist in the registry and have
 * the same shape as the current one (e.g. `-apache`, `-ce.0`). Null when no rule applies or no stop is
 * needed.
 */
export async function upgradePath(repository: string, from: string, to: string, allTags: string[], fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<UpgradePath | null> {
  const rule = ruleFor(repository);
  const f = parseTag(from);
  const t = parseTag(to);
  if (!rule || !f || !t || compareNums(f.nums, t.nums) >= 0) return null;
  const shape = shapeKey(f);
  const tags = allTags.map(parseTag).filter((x): x is TagVersion => Boolean(x && !x.prerelease && shapeKey(x) === shape));
  let series: number[][];
  try {
    series = await rule.series(tags, fetchImpl);
  } catch (e) {
    log.warn(`Could not read the upgrade path for ${repository}`, e);
    return null;
  }
  // Stops are the series strictly after the running version's series and before the target's.
  const between = series.filter((s) => compareNums(s, f.nums.slice(0, s.length)) > 0 && compareNums(s, t.nums.slice(0, s.length)) < 0);
  const via: string[] = [];
  for (const s of between) {
    // Latest release of that series with the same tag shape.
    const best = tags.filter((x) => startsWith(x.nums, s)).sort((a, b) => compareNums(b.nums, a.nums))[0];
    if (best && compareNums(best.nums, f.nums) > 0 && compareNums(best.nums, t.nums) < 0) via.push(best.raw);
  }
  return via.length ? { via, why: rule.why, source: rule.source } : null;
}
