import { describe, expect, it } from "vitest";
import { RegistryClient } from "../src/server/registry/client.js";
import { parseImageRef, withTag, repoOf } from "../src/server/registry/ref.js";
import { UpdateChecker, localDigestFor } from "../src/server/updates.js";
import type { ContainerInfo } from "../src/server/shared/types.js";

describe("parseImageRef", () => {
  it("normalises Docker Hub", () => {
    expect(parseImageRef("postgres:16")).toEqual({ registry: "registry-1.docker.io", repository: "library/postgres", tag: "16", digest: undefined });
    expect(parseImageRef("linuxserver/sonarr")).toMatchObject({ repository: "linuxserver/sonarr", tag: "latest" });
    expect(parseImageRef("docker.io/library/redis:7")).toMatchObject({ registry: "registry-1.docker.io", repository: "library/redis" });
  });
  it("handles other registries, ports and digests", () => {
    expect(parseImageRef("ghcr.io/immich-app/immich-server:v1.2.3")).toMatchObject({ registry: "ghcr.io", repository: "immich-app/immich-server", tag: "v1.2.3" });
    expect(parseImageRef("localhost:5000/app")).toMatchObject({ registry: "localhost:5000", repository: "app", tag: "latest" });
    expect(parseImageRef("quay.io/a/b@sha256:abc")).toMatchObject({ registry: "quay.io", tag: "", digest: "sha256:abc" });
  });
  it("withTag keeps spelling, repoOf strips tags", () => {
    expect(withTag("postgres:16.2-alpine", "16.4-alpine")).toBe("postgres:16.4-alpine");
    expect(withTag("localhost:5000/app", "2")).toBe("localhost:5000/app:2");
    expect(repoOf("postgres:16")).toBe(repoOf("docker.io/library/postgres:17"));
  });
});

/** Fake registry that requires a bearer token, like Docker Hub / GHCR. */
function fakeRegistry(opts: { tags: string[][]; digest: string; private?: boolean }) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.startsWith("https://auth.example/token")) {
      if (opts.private) return new Response("denied", { status: 401 });
      return Response.json({ token: "T" });
    }
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== "Bearer T") {
      return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example/token",service="reg",scope="repository:library/postgres:pull"' } });
    }
    if (url.includes("/manifests/")) return new Response(null, { status: 200, headers: { "docker-content-digest": opts.digest } });
    const page = url.includes("last=") ? 1 : 0;
    const headers: Record<string, string> = {};
    if (page === 0 && opts.tags.length > 1) headers.link = '</v2/library/postgres/tags/list?n=1000&last=x>; rel="next"';
    return Response.json({ tags: opts.tags[page] }, { headers });
  };
  return { fetchImpl, calls };
}

describe("RegistryClient", () => {
  it("authenticates with the bearer challenge, paginates and reads digests", async () => {
    const reg = fakeRegistry({ tags: [["16.1", "16.2"], ["16.3", "17.0"]], digest: "sha256:new" });
    const c = new RegistryClient(reg.fetchImpl);
    const ref = parseImageRef("postgres:16.2");
    expect(await c.listTags(ref)).toEqual(["16.1", "16.2", "16.3", "17.0"]);
    expect(await c.getDigest(ref)).toBe("sha256:new");
    expect(reg.calls.filter((x) => x.includes("auth.example")).length).toBe(1); // token reused
  });
});

const container = (over: Partial<ContainerInfo> = {}): ContainerInfo => ({
  id: "x", name: "db", image: "postgres:16", imageId: "sha256:img", repoDigests: ["postgres@sha256:old"],
  registry: "registry-1.docker.io", repository: "postgres", tag: "16", state: "running", status: "", created: "",
  configFiles: [], mounts: [], envNames: [], networks: [], dependsOn: [], ports: [],
  stateful: { kind: "postgres", reasons: [] }, ...over,
});

describe("UpdateChecker", () => {
  it("detects digest updates on floating tags and offers newer majors", async () => {
    const reg = fakeRegistry({ tags: [["15", "16", "17", "16.4"]], digest: "sha256:new" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container());
    expect(u).toMatchObject({ status: "update", kind: "digest", targetTag: "16", candidates: { major: "17" }, heuristicRisk: "needs_backup" });
  });
  it("reports up to date when digests match", async () => {
    const reg = fakeRegistry({ tags: [["16"]], digest: "sha256:old" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container());
    expect(u.status).toBe("up_to_date");
  });
  it("pinned tags use semver ordering", async () => {
    const reg = fakeRegistry({ tags: [["16.2.0", "17.1.0"]], digest: "sha256:x" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container({ image: "postgres:16.1.0", tag: "16.1.0" }));
    expect(u).toMatchObject({ kind: "minor", targetTag: "16.2.0" });
    expect(u.candidates.major).toBe("17.1.0");
  });
  it("local images are untracked, not errors", async () => {
    const reg = fakeRegistry({ tags: [[]], digest: "" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container({ image: "myapp:dev", tag: "dev", repoDigests: [] }));
    expect(u.status).toBe("untracked");
  });
  it("private registries are untracked", async () => {
    const reg = fakeRegistry({ tags: [[]], digest: "", private: true });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container());
    expect(u.status).toBe("untracked");
  });
  it("matches local digests by repository", () => {
    expect(localDigestFor(parseImageRef("postgres:16"), ["ghcr.io/x/postgres@sha256:a", "postgres@sha256:b"])).toBe("sha256:b");
  });
});

describe("UpdateChecker failure handling", () => {
  it("reports an error (not up to date) when a pinned tag's list can't be fetched", async () => {
    let calls = 0;
    const flaky = async (): Promise<Response> => {
      calls++;
      throw new TypeError("fetch failed");
    };
    const u = await new UpdateChecker(new RegistryClient(flaky as any)).check(container({ image: "postgres:16.1.0", tag: "16.1.0" }));
    expect(u.status).toBe("error");
    expect(calls).toBe(3); // retried
  });
});

describe("major versions are offered, not flagged", () => {
  it("a floating tag on its latest build is up to date even when a newer major exists", async () => {
    const reg = fakeRegistry({ tags: [["15", "16", "17"]], digest: "sha256:old" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container());
    expect(u).toMatchObject({ status: "up_to_date", kind: null, majorAvailable: "17" });
  });
  it("a pinned tag with only a newer major is up to date with the major offered", async () => {
    const reg = fakeRegistry({ tags: [["16.1.0", "17.0.0"]], digest: "sha256:x" });
    const u = await new UpdateChecker(new RegistryClient(reg.fetchImpl)).check(container({ image: "postgres:16.1.0", tag: "16.1.0" }));
    expect(u).toMatchObject({ status: "up_to_date", majorAvailable: "17.0.0" });
  });
});
