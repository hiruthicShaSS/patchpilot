import type { ContainerInfo, Risk, UpdateInfo, UpdateKind } from "./shared/types.js";
import { RegistryClient, RegistryError } from "./registry/client.js";
import { parseImageRef, type ImageRef } from "./registry/ref.js";
import { findCandidates, isFloatingTag, isMajorJump, parseTag } from "./versions/semver.js";

const DB_KINDS = new Set(["postgres", "mysql", "mariadb", "mongo"]);

export function heuristicRisk(c: Pick<ContainerInfo, "stateful">, kind: UpdateKind | null, from: string, to?: string): Risk {
  const isDb = c.stateful.kind !== null && DB_KINDS.has(c.stateful.kind);
  if (isDb && to && kind === "major" && isMajorJump(from, to)) return "manual_steps";
  if (!kind) return "safe";
  if (c.stateful.kind) return "needs_backup";
  if (kind === "major") return "needs_backup";
  return "safe";
}

/** Find the local manifest digest for this image's repository among RepoDigests. */
export function localDigestFor(ref: ImageRef, repoDigests: string[]): string | undefined {
  for (const rd of repoDigests) {
    const [name, digest] = rd.split("@");
    if (!name || !digest) continue;
    const r = parseImageRef(name);
    if (r.registry === ref.registry && r.repository === ref.repository) return digest;
  }
  return undefined;
}

export class UpdateChecker {
  private tagCache = new Map<string, Promise<string[]>>();
  private digestCache = new Map<string, Promise<string>>();
  constructor(private client = new RegistryClient()) {}

  private tags(ref: ImageRef) {
    const key = `${ref.registry}/${ref.repository}`;
    if (!this.tagCache.has(key)) {
      const p = this.client.listTags(ref);
      p.catch(() => this.tagCache.delete(key));
      this.tagCache.set(key, p);
    }
    return this.tagCache.get(key)!;
  }

  async check(c: ContainerInfo): Promise<UpdateInfo> {
    const base = { currentTag: c.tag, candidates: {}, floating: isFloatingTag(c.tag) } as const;
    const ref = parseImageRef(c.image);
    if (c.image.startsWith("sha256:") || (!ref.tag && ref.digest)) {
      return { ...base, status: "untracked", kind: null, note: "Pinned by digest; nothing to compare.", heuristicRisk: "untracked" };
    }
    const local = localDigestFor(ref, c.repoDigests);
    if (!local) {
      return { ...base, status: "untracked", kind: null, note: "Built locally or never pulled from a registry.", heuristicRisk: "untracked" };
    }
    try {
      let tags: string[] = [];
      try {
        if (parseTag(c.tag)) tags = await this.tags(ref);
      } catch (e) {
        if (e instanceof RegistryError && e.status === 401) throw e;
        // Floating tags can still be checked by digest; pinned tags can't be judged without the list.
        if (!base.floating) throw e;
      }
      const candidates = findCandidates(c.tag, tags);
      let remote: string | undefined;
      if (base.floating) {
        const key = `${ref.registry}/${ref.repository}:${c.tag}`;
        if (!this.digestCache.has(key)) this.digestCache.set(key, this.client.getDigest(ref, c.tag));
        remote = await this.digestCache.get(key)!;
      }

      let kind: UpdateKind | null = null;
      let target: string | undefined;
      if (remote && remote !== local) {
        kind = "digest";
        target = c.tag;
      } else if (candidates.patch) [kind, target] = ["patch", candidates.patch];
      else if (candidates.minor) [kind, target] = ["minor", candidates.minor];
      // A newer MAJOR alone is not a pending update: the user chose this version line (e.g. 16-alpine),
      // and moving to a new major is a deliberate decision. It's offered, not flagged.

      return {
        ...base,
        status: kind ? "update" : "up_to_date",
        kind,
        targetTag: target,
        majorAvailable: candidates.major,
        candidates,
        localDigest: local,
        remoteDigest: remote,
        currentVersion: c.ociVersion,
        heuristicRisk: heuristicRisk(c, kind, c.tag, target),
      };
    } catch (e) {
      if (e instanceof RegistryError && (e.status === 401 || e.status === 403 || e.status === 404)) {
        return { ...base, status: "untracked", kind: null, localDigest: local, note: e.status === 404 || ref.registry === "registry-1.docker.io" ? "Not found in a public registry: built locally or private." : `Private registry (${e.message}).`, heuristicRisk: "untracked" };
      }
      return { ...base, status: "error", kind: null, localDigest: local, error: (e as Error).message, heuristicRisk: "untracked" };
    }
  }
}

/** Run async work with a concurrency cap. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );
  return out;
}
