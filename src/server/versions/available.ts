import { RegistryClient } from "../registry/client.js";
import { parseImageRef } from "../registry/ref.js";
import { newerVersions, type VersionOption } from "./semver.js";
import type { ContainerInfo, UpdateInfo } from "../shared/types.js";

const client = new RegistryClient();
const cache = new Map<string, { at: number; tags: Promise<string[]> }>();
const TTL = 10 * 60_000;

export async function tagsFor(image: string): Promise<string[]> {
  const ref = parseImageRef(image);
  const key = `${ref.registry}/${ref.repository}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.tags;
  const tags = client.listTags(ref);
  cache.set(key, { at: Date.now(), tags });
  tags.catch(() => cache.delete(key));
  return tags;
}

export interface AvailableVersions {
  current: string;
  /** A newer build of the same tag exists (floating tags only). */
  rebuild: boolean;
  recommended?: string;
  versions: VersionOption[];
}

/** Every version a container can be upgraded to, newest first. */
export async function availableVersions(c: ContainerInfo & { update?: UpdateInfo }, includePrerelease = false): Promise<AvailableVersions> {
  if (!c.update || c.update.status === "untracked") throw Object.assign(new Error("This image has no public registry to list versions from."), { statusCode: 400 });
  const tags = await tagsFor(c.image);
  return {
    current: c.tag,
    rebuild: c.update.kind === "digest",
    recommended: c.update.targetTag,
    versions: newerVersions(c.tag, tags, includePrerelease),
  };
}

/** Is `to` a valid target for this container (a newer same-shape tag, or a rebuild of the current one)? */
export async function validateTarget(c: ContainerInfo & { update?: UpdateInfo }, to: string): Promise<VersionOption["kind"] | "digest"> {
  if (to === c.tag) {
    if (c.update?.kind === "digest") return "digest";
    throw Object.assign(new Error(`${c.name} already runs the latest build of ${to}.`), { statusCode: 400 });
  }
  const { versions } = await availableVersions(c, true);
  const v = versions.find((x) => x.tag === to);
  if (!v) throw Object.assign(new Error(`${to} is not a newer version of ${c.repository} with the same tag format as ${c.tag}.`), { statusCode: 400 });
  return v.kind;
}
