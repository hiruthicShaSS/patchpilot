export interface ImageRef {
  /** Registry host as used for API calls (Docker Hub = registry-1.docker.io). */
  registry: string;
  /** Repository path, e.g. `library/postgres`, `linuxserver/sonarr`. */
  repository: string;
  tag: string;
  digest?: string;
}

const DOCKER_HUB = "registry-1.docker.io";

/** Parse `[registry/]repo[:tag][@digest]` the way the Docker CLI does. */
export function parseImageRef(ref: string): ImageRef {
  let rest = ref.trim();
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  let tag = "";
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1);
    rest = rest.slice(0, lastColon);
  }
  let registry = DOCKER_HUB;
  const first = rest.split("/")[0]!;
  if (rest.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")) {
    registry = first;
    rest = rest.slice(first.length + 1);
  }
  if (registry === "docker.io" || registry === "index.docker.io") registry = DOCKER_HUB;
  if (registry === DOCKER_HUB && !rest.includes("/")) rest = `library/${rest}`;
  if (!tag && !digest) tag = "latest";
  return { registry, repository: rest.toLowerCase(), tag, digest };
}

export function isDockerHub(r: ImageRef) {
  return r.registry === DOCKER_HUB;
}

/** Human-friendly short name: `postgres`, `ghcr.io/foo/bar`. */
export function displayRepo(r: ImageRef): string {
  if (isDockerHub(r)) return r.repository.replace(/^library\//, "");
  return `${r.registry}/${r.repository}`;
}

/** Rebuild an image reference with a different tag, keeping the user's original spelling. */
export function withTag(original: string, newTag: string): string {
  const noDigest = original.split("@")[0]!;
  const lastSlash = noDigest.lastIndexOf("/");
  const lastColon = noDigest.lastIndexOf(":");
  const base = lastColon > lastSlash ? noDigest.slice(0, lastColon) : noDigest;
  return `${base}:${newTag}`;
}

/** Strip tag/digest: `ghcr.io/a/b:1` -> `ghcr.io/a/b`. Used to make sure a plan never swaps images. */
export function repoOf(ref: string): string {
  const r = parseImageRef(ref);
  return `${r.registry}/${r.repository}`;
}
