/**
 * Tag version parsing for container images. Image tags are "semver-ish": `16`, `16.4`, `16.4-alpine`,
 * `v2.11.3`, `1.25.3-alpine3.19`, `2024.10.1`, `latest`. We compare tags that share the same shape
 * (prefix, number of numeric components and suffix) so `16-alpine` is only compared with other
 * `<n>-alpine` tags and never with `16.4-bookworm`.
 */
export interface TagVersion {
  raw: string;
  prefix: string; // "v" or ""
  nums: number[];
  /** Everything after the numeric part, e.g. "-alpine", "-alpine3.19". Empty for plain versions. */
  suffix: string;
  /** Pre-release marker (rc, beta, alpha, dev, ...) — such tags are never offered as targets. */
  prerelease: boolean;
}

const PRERELEASE = /(^|[-._])(rc|beta|alpha|dev|pre|preview|nightly|snapshot|canary|test|edge|unstable)\d*([-._]|$)/i;

export function parseTag(tag: string): TagVersion | null {
  const m = /^(v|V)?(\d+(?:\.\d+){0,3})(.*)$/.exec(tag);
  if (!m) return null;
  const nums = m[2]!.split(".").map(Number);
  if (nums.some((n) => !Number.isSafeInteger(n))) return null;
  const suffix = m[3] ?? "";
  // A suffix that is purely a build hash/date (e.g. "-20240101") is fine; we keep it as part of shape.
  return { raw: tag, prefix: (m[1] ?? "").toLowerCase(), nums, suffix, prerelease: PRERELEASE.test(suffix) };
}

/** Shape key: tags with the same key are comparable. Digits inside the suffix are normalised. */
export function shapeKey(v: TagVersion): string {
  return `${v.prefix}|${v.nums.length}|${v.suffix.replace(/\d+(\.\d+)*/g, "#")}`;
}

export function compareNums(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Compare two tags of the same shape. Suffix versions (alpine3.18 vs 3.19) break ties. */
export function compareTags(a: TagVersion, b: TagVersion): number {
  const d = compareNums(a.nums, b.nums);
  if (d) return d;
  const sa = (a.suffix.match(/\d+/g) ?? []).map(Number);
  const sb = (b.suffix.match(/\d+/g) ?? []).map(Number);
  return compareNums(sa, sb);
}

/** Floating tags move over time and are tracked by digest: `latest`, `stable`, `16`, `16-alpine`. */
export function isFloatingTag(tag: string): boolean {
  const v = parseTag(tag);
  if (!v) return true; // latest, stable, main, lts, ...
  if (/\d{8}|[0-9a-f]{7,}/i.test(v.suffix)) return false; // dated or hashed builds are pinned
  return v.nums.length < 3;
}

export type BumpKind = "patch" | "minor" | "major";

export function bumpKind(from: TagVersion, to: TagVersion): BumpKind | null {
  if (compareTags(to, from) <= 0) return null;
  if ((to.nums[0] ?? 0) !== (from.nums[0] ?? 0)) return "major";
  if (from.nums.length >= 2 && (to.nums[1] ?? 0) !== (from.nums[1] ?? 0)) return "minor";
  return "patch";
}

export interface Candidates {
  patch?: string;
  minor?: string;
  major?: string;
}

/**
 * Given the running tag and the registry's tag list, return the newest tag of each bump kind
 * that has exactly the same shape as the running tag. Pre-releases are ignored unless the
 * current tag is itself a pre-release.
 */
export function findCandidates(current: string, tags: string[]): Candidates {
  const cur = parseTag(current);
  if (!cur) return {};
  const key = shapeKey(cur);
  const best: Candidates = {};
  const bestV: Partial<Record<BumpKind, TagVersion>> = {};
  for (const t of tags) {
    const v = parseTag(t);
    if (!v || shapeKey(v) !== key) continue;
    if (v.prerelease && !cur.prerelease) continue;
    // Suffix words must match exactly (e.g. "-alpine3.19" may move to "-alpine3.20", but "-alpine" stays "-alpine").
    if (v.suffix.replace(/[\d.]+/g, "") !== cur.suffix.replace(/[\d.]+/g, "")) continue;
    const kind = bumpKind(cur, v);
    if (!kind) continue;
    const prev = bestV[kind];
    if (!prev || compareTags(v, prev) > 0) {
      bestV[kind] = v;
      best[kind] = t;
    }
  }
  return best;
}

/** Is a move between these tags a database-incompatible major jump? */
export function isMajorJump(from: string, to: string): boolean {
  const a = parseTag(from);
  const b = parseTag(to);
  if (!a || !b) return false;
  return (a.nums[0] ?? 0) !== (b.nums[0] ?? 0);
}

/** Version in range (from, to] — used to pick release notes between two versions. */
export function inRange(v: string, from: string, to: string): boolean {
  const pv = parseTag(v.replace(/^[^\d]*(?=\d)/, ""));
  const pf = parseTag(from.replace(/^[^\d]*(?=\d)/, ""));
  const pt = parseTag(to.replace(/^[^\d]*(?=\d)/, ""));
  if (!pv || !pf || !pt) return false;
  return compareNums(pv.nums, pf.nums) > 0 && compareNums(pv.nums, pt.nums) <= 0;
}

export interface VersionOption {
  tag: string;
  kind: BumpKind;
}

/**
 * Every tag newer than `current` with the same shape (prefix, depth, suffix words), newest first.
 * Pre-releases are excluded unless `includePrerelease` (or the current tag is one).
 */
export function newerVersions(current: string, tags: string[], includePrerelease = false): VersionOption[] {
  const cur = parseTag(current);
  if (!cur) return [];
  const key = shapeKey(cur);
  const words = cur.suffix.replace(/[\d.]+/g, "");
  const seen = new Set<string>();
  const out: Array<VersionOption & { v: TagVersion }> = [];
  for (const t of tags) {
    if (seen.has(t)) continue;
    seen.add(t);
    const v = parseTag(t);
    if (!v || shapeKey(v) !== key || v.suffix.replace(/[\d.]+/g, "") !== words) continue;
    if (v.prerelease && !cur.prerelease && !includePrerelease) continue;
    const kind = bumpKind(cur, v);
    if (kind) out.push({ tag: t, kind, v });
  }
  return out.sort((a, b) => compareTags(b.v, a.v)).map(({ tag, kind }) => ({ tag, kind }));
}
