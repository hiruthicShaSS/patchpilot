import { describe, expect, it } from "vitest";
import { enrichScan, inAdvisoryRange, isMature, matchAdvisories, publishedAt, releaseGroups } from "../src/server/intel.js";
import { RegistryClient } from "../src/server/registry/client.js";
import type { ContainerInfo, UpdateInfo } from "../src/server/shared/types.js";

const c = (over: Partial<ContainerInfo>): ContainerInfo => ({
  id: over.name ?? "x", name: "x", image: "", imageId: "", repoDigests: [], registry: "ghcr.io", repository: "", tag: "", state: "running",
  status: "", created: "", project: "app", configFiles: [], mounts: [], envNames: [], networks: [], dependsOn: [], ports: [],
  stateful: { kind: null, reasons: [] }, ...over,
});

describe("release groups", () => {
  it("groups services from one publisher on the same version", () => {
    const g = releaseGroups([
      c({ name: "immich-server", repository: "immich-app/immich-server", tag: "v1.105.1" }),
      c({ name: "immich-ml", repository: "immich-app/immich-machine-learning", tag: "v1.105.1" }),
      c({ name: "db", repository: "library/postgres", registry: "registry-1.docker.io", tag: "16.2" }),
      c({ name: "redis", repository: "library/redis", registry: "registry-1.docker.io", tag: "16.2" }),
    ]);
    expect(g.get("immich-server")).toEqual(["immich-ml"]);
    expect(g.get("immich-ml")).toEqual(["immich-server"]);
    expect(g.has("db")).toBe(false); // official images never group
  });
  it("ignores floating tags, replicas, other projects and other versions", () => {
    const g = releaseGroups([
      c({ name: "a", repository: "linuxserver/sonarr", tag: "latest" }),
      c({ name: "b", repository: "linuxserver/radarr", tag: "latest" }),
      c({ name: "w1", repository: "acme/worker", tag: "1.2.3" }),
      c({ name: "w2", repository: "acme/worker", tag: "1.2.3" }),
      c({ name: "n1", repository: "n8nio/n8n", tag: "2.45.7", project: "one" }),
      c({ name: "n2", repository: "n8nio/runners", tag: "2.45.7", project: "two" }),
      c({ name: "p1", repository: "pp/app", tag: "1.0.0" }),
      c({ name: "p2", repository: "pp/worker", tag: "1.0.1" }),
    ]);
    expect(g.size).toBe(0);
  });
});

describe("advisory ranges", () => {
  it("matches GitHub version ranges", () => {
    expect(inAdvisoryRange([1, 3, 0], ">= 1.0.0, < 1.4.2")).toBe(true);
    expect(inAdvisoryRange([1, 4, 2], ">= 1.0.0, < 1.4.2")).toBe(false);
    expect(inAdvisoryRange([0, 9], ">= 1.0.0, < 1.4.2")).toBe(false);
    expect(inAdvisoryRange([2, 3], "<= 2.3")).toBe(true);
    expect(inAdvisoryRange([2, 3, 1], "<= 2.3")).toBe(false);
    expect(inAdvisoryRange([5, 0], "= 5.0")).toBe(true);
    expect(inAdvisoryRange([1, 0], "garbage")).toBe(false);
  });
  it("reports advisories for the running version and whether each target fixes them", () => {
    const list = [
      { ghsa_id: "GHSA-1", cve_id: "CVE-2026-1", summary: "RCE", severity: "critical", html_url: "u1", vulnerabilities: [{ vulnerable_version_range: "< 1.23.16", patched_versions: "1.23.16" }] },
      { ghsa_id: "GHSA-2", summary: "XSS", severity: "medium", html_url: "u2", vulnerabilities: [{ vulnerable_version_range: "< 2.0.0", patched_versions: "2.0.0" }] },
      { ghsa_id: "GHSA-3", summary: "old", severity: "low", html_url: "u3", vulnerabilities: [{ vulnerable_version_range: "< 1.0.0" }] },
    ];
    const sec = matchAdvisories(list, [1, 23, 0], [1, 23, 17], [2, 5, 13])!;
    expect(sec.advisories.map((a) => a.id)).toEqual(["CVE-2026-1", "GHSA-2"]);
    expect(sec.fixedByUpdate).toBe(false); // the 1.x patch fixes the RCE but not the XSS
    expect(sec.fixedByUpgrade).toBe(true);
    expect(matchAdvisories(list, [2, 5, 13])).toBeUndefined();
  });
});

describe("maturity", () => {
  const u = (over: Partial<UpdateInfo>): UpdateInfo => ({ status: "update", kind: "patch", currentTag: "1", candidates: {}, floating: false, heuristicRisk: "safe", ...over });
  const now = Date.parse("2026-12-10T00:00:00Z");
  it("waits for new releases unless they fix a vulnerability", () => {
    expect(isMature(u({ targetPublishedAt: "2026-12-09T00:00:00Z" }), 3, now)).toBe(false);
    expect(isMature(u({ targetPublishedAt: "2026-12-01T00:00:00Z" }), 3, now)).toBe(true);
    expect(isMature(u({}), 3, now)).toBe(false); // unknown age: not automatic
    expect(isMature(u({}), 0, now)).toBe(true);
    expect(isMature(u({ targetPublishedAt: "2026-12-09T00:00:00Z", security: { advisories: [], fixedByUpdate: true, fixedByUpgrade: true } }), 3, now)).toBe(true);
  });
});

describe("publish dates", () => {
  it("reads Docker Hub tag dates from the Hub API and other registries from the image config", async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      calls.push(url);
      if (url.startsWith("https://hub.docker.com/v2/namespaces/library/repositories/redis/tags/7.2.17-alpine")) return Response.json({ tag_last_pushed: "2026-11-01T10:00:00Z" });
      if (url.endsWith("/manifests/v2.0.0")) return Response.json({ manifests: [{ digest: "sha256:arm", platform: { os: "linux", architecture: "arm64" } }, { digest: "sha256:amd", platform: { os: "linux", architecture: "amd64" } }] });
      if (url.endsWith("/manifests/sha256:amd")) return Response.json({ config: { digest: "sha256:cfg" } });
      if (url.endsWith("/blobs/sha256:cfg")) return Response.json({ created: "2026-10-05T08:00:00Z" });
      return new Response("", { status: 404 });
    };
    const client = new RegistryClient(fetchImpl as any);
    expect(await publishedAt("redis:7.2.4-alpine", "7.2.17-alpine", undefined, client, fetchImpl as any)).toBe("2026-11-01T10:00:00Z");
    expect(await publishedAt("ghcr.io/acme/app:v1.0.0", "v2.0.0", undefined, client, fetchImpl as any)).toBe("2026-10-05T08:00:00Z");
    // Cached: a second lookup makes no requests.
    const n = calls.length;
    expect(await publishedAt("ghcr.io/acme/app:v1.0.0", "v2.0.0", undefined, client, fetchImpl as any)).toBe("2026-10-05T08:00:00Z");
    expect(calls.length).toBe(n);
  });

  it("enriches a scan with release dates, advisories and release groups", async () => {
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.includes("/tags/1.23.17")) return Response.json({ tag_last_pushed: "2026-09-01T00:00:00Z" });
      if (url.includes("/repos/louislam/uptime-kuma/security-advisories"))
        return Response.json([{ ghsa_id: "GHSA-k", summary: "SSRF", severity: "high", html_url: "u", vulnerabilities: [{ vulnerable_version_range: "< 1.23.16", patched_versions: "1.23.16" }] }]);
      return Response.json([]);
    };
    const kuma = { ...c({ name: "kuma", image: "louislam/uptime-kuma:1.23.0", registry: "registry-1.docker.io", repository: "louislam/uptime-kuma", tag: "1.23.0" }),
      update: { status: "update", kind: "patch", currentTag: "1.23.0", targetTag: "1.23.17", candidates: {}, floating: false, heuristicRisk: "safe", majorAvailable: "2.5.13" } as UpdateInfo };
    await enrichScan([kuma], { fetchImpl: fetchImpl as any });
    expect(kuma.update.targetPublishedAt).toBe("2026-09-01T00:00:00Z");
    expect(kuma.update.security?.advisories[0]?.id).toBe("GHSA-k");
    expect(kuma.update.security?.fixedByUpdate).toBe(true);
  });
});
