import { describe, expect, it } from "vitest";
import { redact } from "../src/server/log.js";
import { encrypt, decrypt } from "../src/server/crypto.js";
import { addEnvReference, editImage, swapVolume, upsertDotEnv } from "../src/server/exec/compose.js";
import { extractChangelogSection, githubRepoFrom, condense } from "../src/server/research/research.js";
import { classifyStateful } from "../src/server/docker/discovery.js";

describe("redact", () => {
  it("removes credentials", () => {
    expect(redact("key AIzaSyA1234567890abcdefghijklmnop")).not.toContain("AIzaSy");
    expect(redact("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
    expect(redact('{"password":"hunter2"}')).not.toContain("hunter2");
    expect(redact("smtp://me:pa55@mail.example.com")).toBe("smtp://me:[redacted]@mail.example.com");
    expect(redact("PATCHPILOT_PASSWORD is not set")).toBe("PATCHPILOT_PASSWORD is not set");
  });
});

describe("crypto", () => {
  it("round-trips with AES-GCM and detects tampering", () => {
    const c = encrypt("AIza-secret");
    expect(c).not.toContain("AIza");
    expect(decrypt(c)).toBe("AIza-secret");
    const parts = c.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
});

describe("compose edits", () => {
  const yml = `services:\n  app:\n    image: 'ghcr.io/a/b:1.0.0'   # keep me\n    environment:\n      - A=1\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n`;
  it("replaces the image in place", () => {
    const r = editImage(yml, "app", "ghcr.io/a/b:1.1.0");
    expect(r.text).toContain("image: 'ghcr.io/a/b:1.1.0'   # keep me");
    expect(r.oldImage).toBe("ghcr.io/a/b:1.0.0");
  });
  it("routes variable images to .env", () => {
    expect(editImage("services:\n  app:\n    image: ${APP_IMAGE}\n", "app", "x:2").envVar).toEqual({ name: "APP_IMAGE", value: "x:2" });
    expect(editImage("services:\n  app:\n    image: x:${TAG:-1}\n", "app", "x:2").envVar).toEqual({ name: "TAG", value: "2" });
  });
  it("adds env references and swaps volumes", () => {
    expect(addEnvReference(yml, "app", ["NEW_KEY"])).toContain("NEW_KEY=${NEW_KEY}");
    const swapped = swapVolume(yml, "app", "data", "data_17");
    expect(swapped).toContain("- data_17:/data");
    expect(swapped).toMatch(/data_17: \{\}/);
    expect(swapped).toMatch(/\n  data: \{\}/); // old volume still declared
  });
  it("upserts .env lines", () => {
    expect(upsertDotEnv("A=1\n# c\nB=2\n", { B: "3", C: "has space" })).toBe("A=1\n# c\nB=3\nC='has space'\n");
  });
});

describe("research helpers", () => {
  it("finds GitHub repos and changelog sections", () => {
    expect(githubRepoFrom("https://github.com/immich-app/immich")).toBe("immich-app/immich");
    expect(githubRepoFrom("git@github.com:foo/bar.git")).toBe("foo/bar");
    const cl = "# Changelog\n## 2.1.0\n- new\n## 2.0.1\n- fix\n## 2.0.0\n- old\n";
    expect(extractChangelogSection(cl, "2.0.0", "2.1.0")).toBe("## 2.1.0\n- new\n## 2.0.1\n- fix");
    const long = Array.from({ length: 2000 }, (_, i) => (i % 50 === 0 ? "BREAKING: removed X" : "minor tweak line")).join("\n");
    expect(condense(long, 500)).toContain("BREAKING");
  });
});

describe("classifyStateful", () => {
  it("recognises databases and data volumes", () => {
    expect(classifyStateful("postgres", []).kind).toBe("postgres");
    expect(classifyStateful("bitnami/mariadb", []).kind).toBe("mariadb");
    expect(classifyStateful("valkey/valkey", []).kind).toBe("redis");
    expect(classifyStateful("app", [{ type: "volume", name: "v", source: "", destination: "/app/data", rw: true }]).kind).toBe("volume");
    expect(classifyStateful("app", [{ type: "bind", source: "/var/run/docker.sock", destination: "/var/run/docker.sock", rw: true }]).kind).toBeNull();
  });
});
