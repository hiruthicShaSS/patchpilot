import { describe, expect, it } from "vitest";
import { bumpKind, compareTags, findCandidates, inRange, isFloatingTag, isMajorJump, parseTag } from "../src/server/versions/semver.js";

describe("parseTag", () => {
  it("parses common shapes", () => {
    expect(parseTag("16.4-alpine")).toMatchObject({ nums: [16, 4], suffix: "-alpine", prefix: "" });
    expect(parseTag("v2.11.3")).toMatchObject({ nums: [2, 11, 3], prefix: "v" });
    expect(parseTag("latest")).toBeNull();
    expect(parseTag("1.0.0-rc1")?.prerelease).toBe(true);
  });
});

describe("isFloatingTag", () => {
  it("treats latest and short versions as floating", () => {
    for (const t of ["latest", "stable", "17-alpine", "2", "16.4"]) expect(isFloatingTag(t)).toBe(true);
    for (const t of ["16.4.1", "v1.2.3", "1.2.3-alpine", "2024.10.1"]) expect(isFloatingTag(t)).toBe(false);
  });
});

describe("findCandidates", () => {
  const tags = ["1.2.3", "1.2.4", "1.2.10", "1.3.0", "1.10.1", "2.0.0", "2.1.0-rc1", "1.2.11-alpine", "latest", "1.2.12-beta1"];
  it("orders numerically, not lexically", () => {
    expect(findCandidates("1.2.3", tags)).toEqual({ patch: "1.2.10", minor: "1.10.1", major: "2.0.0" });
  });
  it("keeps the suffix", () => {
    expect(findCandidates("1.2.3-alpine", tags)).toEqual({ patch: "1.2.11-alpine" });
  });
  it("ignores prereleases", () => {
    expect(findCandidates("2.0.0", tags)).toEqual({});
  });
  it("keeps prefix shape", () => {
    expect(findCandidates("v1.10.0", ["v1.10.4", "v1.12.0", "1.99.0", "v2.0.0-beta"])).toEqual({ patch: "v1.10.4", minor: "v1.12.0" });
  });
  it("handles floating major tags", () => {
    expect(findCandidates("16-alpine", ["15-alpine", "16-alpine", "17-alpine", "18-alpine", "18", "18-bookworm"])).toEqual({ major: "18-alpine" });
  });
  it("lets alpine3.x suffix versions move but not change words", () => {
    expect(findCandidates("1.25.3-alpine3.18", ["1.25.4-alpine3.19", "1.25.5-bookworm", "1.25.5-alpine-slim"])).toEqual({ patch: "1.25.4-alpine3.19" });
  });
});

describe("helpers", () => {
  it("bumpKind / compare / major / range", () => {
    expect(bumpKind(parseTag("1.2.3")!, parseTag("1.2.4")!)).toBe("patch");
    expect(bumpKind(parseTag("1.2.3")!, parseTag("1.3.0")!)).toBe("minor");
    expect(bumpKind(parseTag("1.2.3")!, parseTag("1.2.3")!)).toBeNull();
    expect(compareTags(parseTag("1.9")!, parseTag("1.10")!)).toBeLessThan(0);
    expect(isMajorJump("16.2-alpine", "17.0-alpine")).toBe(true);
    expect(isMajorJump("16.2", "16.9")).toBe(false);
    expect(inRange("v1.2.5", "1.2.3", "1.3.0")).toBe(true);
    expect(inRange("1.2.3", "1.2.3", "1.3.0")).toBe(false);
    expect(inRange("1.3.1", "1.2.3", "1.3.0")).toBe(false);
  });
});

import { newerVersions } from "../src/server/versions/semver.js";
describe("newerVersions", () => {
  it("lists every newer same-shape tag, newest first", () => {
    const tags = ["1.2.3", "1.2.4", "1.10.0", "1.3.0", "2.0.0", "2.0.0-rc1", "1.2.4-alpine", "0.9.0", "latest"];
    expect(newerVersions("1.2.3", tags)).toEqual([
      { tag: "2.0.0", kind: "major" }, { tag: "1.10.0", kind: "minor" }, { tag: "1.3.0", kind: "minor" }, { tag: "1.2.4", kind: "patch" },
    ]);
    expect(newerVersions("1.2.3", tags, true)[0]).toEqual({ tag: "2.0.0", kind: "major" });
    expect(newerVersions("latest", tags)).toEqual([]);
  });
});
