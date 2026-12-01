/**
 * Extra facts about pending updates, gathered after a scan: how old the target version is, whether the
 * running version has published security advisories (and whether the update fixes them), and which
 * services of a stack ship together and should move together.
 */
import type { ContainerInfo, SecurityAdvisory, UpdateInfo } from "./shared/types.js";
import { RegistryClient, type FetchLike } from "./registry/client.js";
import { isDockerHub, parseImageRef } from "./registry/ref.js";
import { compareNums, isFloatingTag, parseTag } from "./versions/semver.js";
import { Researcher } from "./research/research.js";
import { getCached, putCached } from "./db.js";
import { config } from "./config.js";
import { log } from "./log.js";

type Scanned = ContainerInfo & { update: UpdateInfo };

// ---------- release groups ----------

/**
 * Services of one compose project that come from the same publisher and run the same version (Immich
 * server + machine learning, n8n + its runners, a paperless app + its worker) form a release group:
 * upgrading one without the other usually breaks the pair. Official single-name images (`postgres`,
 * `redis`) and floating tags (`latest`) never group.
 */
export function releaseGroups(containers: ContainerInfo[]): Map<string, string[]> {
  const buckets = new Map<string, ContainerInfo[]>();
  for (const c of containers) {
    if (!c.project || !c.tag || isFloatingTag(c.tag) || !parseTag(c.tag)) continue;
    const parts = c.repository.split("/");
    if (parts.length < 2 || parts[0] === "library") continue;
    const key = `${c.project}|${c.registry}|${parts.slice(0, -1).join("/")}|${c.tag}`;
    buckets.set(key, [...(buckets.get(key) ?? []), c]);
  }
  const out = new Map<string, string[]>();
  for (const members of buckets.values()) {
    const repos = new Set(members.map((m) => m.repository));
    if (repos.size < 2) continue; // replicas of one image are not a release group
    for (const m of members) out.set(m.name, members.filter((x) => x.name !== m.name && x.repository !== m.repository).map((x) => x.name));
  }
  return out;
}

// ---------- version age ----------

/** When was this tag (or the digest it points to now) published? Cached; null when unknown. */
export async function publishedAt(image: string, tag: string, digest: string | undefined, client: RegistryClient, fetchImpl: FetchLike): Promise<string | null> {
  const ref = parseImageRef(image);
  const cacheKey = `published:${ref.registry}/${ref.repository}:${tag}@${digest ?? ""}`;
  const hit = getCached<{ at: string | null }>(cacheKey, digest ? 24 * 365 : 24);
  if (hit) return hit.at;
  let at: string | null = null;
  try {
    if (isDockerHub(ref)) {
      // Docker Hub's API knows when each tag was pushed; reading manifests would count against pull limits.
      const [ns, name] = ref.repository.includes("/") ? ref.repository.split("/", 2) : ["library", ref.repository];
      const res = await fetchImpl(`https://hub.docker.com/v2/namespaces/${ns}/repositories/${name}/tags/${encodeURIComponent(tag)}`, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const body = (await res.json()) as { tag_last_pushed?: string; last_updated?: string };
        at = body.tag_last_pushed ?? body.last_updated ?? null;
      }
    } else {
      at = await client.getCreated(ref, tag);
    }
  } catch (e) {
    log.warn(`Could not read the publish date of ${image}:${tag}`, e);
    return null;
  }
  putCached(cacheKey, { at });
  return at;
}

// ---------- security advisories ----------

interface GhAdvisory {
  ghsa_id: string;
  cve_id?: string | null;
  summary: string;
  severity?: string;
  html_url: string;
  state?: string;
  vulnerabilities?: Array<{ vulnerable_version_range?: string | null; patched_versions?: string | null }>;
}

const nums = (v: string) => parseTag(v.trim())?.nums ?? null;

/** Does version `v` fall in a GitHub range like ">= 1.0.0, < 1.4.2" or "<= 2.3"? Unknown -> false. */
export function inAdvisoryRange(v: number[], range: string): boolean {
  const parts = range.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return false;
  for (const p of parts) {
    const m = /^(>=|<=|>|<|=)?\s*v?([\d.]+)/.exec(p);
    if (!m) return false;
    const bound = nums(m[2]!);
    if (!bound) return false;
    const c = compareNums(v, bound);
    const op = m[1] ?? "=";
    if ((op === ">=" && c < 0) || (op === ">" && c <= 0) || (op === "<=" && c > 0) || (op === "<" && c >= 0) || (op === "=" && c !== 0)) return false;
  }
  return true;
}

function versionOf(tag: string | undefined, ociVersion?: string): number[] | null {
  if (tag && !isFloatingTag(tag)) {
    const n = nums(tag);
    if (n) return n;
  }
  return ociVersion ? nums(ociVersion) : tag ? nums(tag) : null;
}

/** Published advisories of a GitHub repo (cached for a day). */
async function repoAdvisories(repo: string, fetchImpl: FetchLike): Promise<GhAdvisory[]> {
  const cacheKey = `advisories:${repo}`;
  const hit = getCached<GhAdvisory[]>(cacheKey, 24);
  if (hit) return hit;
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "PatchPilot" };
  if (config.githubToken) headers.Authorization = `Bearer ${config.githubToken}`;
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`, { headers, signal: AbortSignal.timeout(15000) });
  if (res.status === 403 || res.status === 429) throw new Error("GitHub rate limit reached (set GITHUB_TOKEN to raise it)");
  const list = res.ok ? ((await res.json()) as GhAdvisory[]) : [];
  const slim = list.map((a) => ({ ghsa_id: a.ghsa_id, cve_id: a.cve_id, summary: a.summary, severity: a.severity, html_url: a.html_url,
    vulnerabilities: (a.vulnerabilities ?? []).map((v) => ({ vulnerable_version_range: v.vulnerable_version_range, patched_versions: v.patched_versions })) }));
  putCached(cacheKey, slim);
  return slim;
}

/** Advisories that affect the running version, and whether the update / the newer major fixes them. */
export function matchAdvisories(list: GhAdvisory[], current: number[], update?: number[] | null, upgrade?: number[] | null): UpdateInfo["security"] {
  const affecting: SecurityAdvisory[] = [];
  let fixedByUpdate = true;
  let fixedByUpgrade = true;
  for (const a of list) {
    const ranges = (a.vulnerabilities ?? []).map((v) => v.vulnerable_version_range).filter((r): r is string => Boolean(r));
    if (!ranges.some((r) => inAdvisoryRange(current, r))) continue;
    const patched = (a.vulnerabilities ?? []).map((v) => v.patched_versions).find(Boolean) ?? undefined;
    affecting.push({ id: a.cve_id ?? a.ghsa_id, summary: a.summary, severity: a.severity ?? "unknown", url: a.html_url, patched: patched ?? undefined });
    if (!update || ranges.some((r) => inAdvisoryRange(update, r))) fixedByUpdate = false;
    if (!upgrade || ranges.some((r) => inAdvisoryRange(upgrade, r))) fixedByUpgrade = false;
  }
  if (!affecting.length) return undefined;
  return { advisories: affecting, fixedByUpdate, fixedByUpgrade };
}

// ---------- enrich a scan ----------

export async function enrichScan(containers: Scanned[], opts: { fetchImpl?: FetchLike; client?: RegistryClient } = {}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const client = opts.client ?? new RegistryClient(fetchImpl);
  const groups = releaseGroups(containers);
  for (const c of containers) {
    const g = groups.get(c.name);
    if (g?.length) c.releaseGroup = g;
  }
  const researcher = new Researcher(fetchImpl);
  let githubBlocked = false;
  // Few at a time: these are extra registry and GitHub calls, and only for containers with something newer.
  const work = containers.filter((c) => c.update.status === "update" || c.update.majorAvailable);
  for (let i = 0; i < work.length; i += 3) {
    await Promise.all(work.slice(i, i + 3).map(async (c) => {
      const u = c.update;
      if (u.targetTag) {
        const at = await publishedAt(c.image, u.targetTag, u.kind === "digest" ? u.remoteDigest : undefined, client, fetchImpl);
        if (at) u.targetPublishedAt = at;
      }
      if (githubBlocked) return;
      const current = versionOf(c.tag, c.ociVersion);
      if (!current) return;
      try {
        const repo = await researcher.resolveRepo(c);
        if (!repo) return;
        const list = await repoAdvisories(repo, fetchImpl);
        const sec = matchAdvisories(list, current, u.targetTag && u.kind !== "digest" ? versionOf(u.targetTag) : null, u.majorAvailable ? versionOf(u.majorAvailable) : null);
        if (sec) u.security = sec;
      } catch (e) {
        githubBlocked = /rate limit/i.test((e as Error).message);
        log.warn(`Security advisories for ${c.name} unavailable`, e);
      }
    }));
  }
}

/** Is the update's target old enough to apply automatically (or does it fix a vulnerability)? */
export function isMature(u: UpdateInfo, minDays: number, now = Date.now()): boolean {
  if (u.security?.fixedByUpdate) return true;
  if (minDays <= 0) return true;
  if (!u.targetPublishedAt) return false;
  return now - Date.parse(u.targetPublishedAt) >= minDays * 86400_000;
}
