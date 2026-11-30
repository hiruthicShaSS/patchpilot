import { describe, expect, it } from "vitest";
import { agentCommandAllowed, isComposeRelatedFile } from "../src/server/agent/protocol.js";
import { containerUrl, guardPlan } from "../src/server/plan/guards.js";
import type { ContainerInfo, UpgradePlan } from "../src/server/shared/types.js";

describe("agent command policy", () => {
  const H = "patchpilot:latest";
  it("allows what the executor needs", () => {
    for (const argv of [
      ["docker", "ps", "-a"],
      ["docker", "inspect", "x"],
      ["docker", "compose", "-p", "demo", "pull", "web"],
      ["docker-compose", "-p", "demo", "up", "-d", "--no-deps", "web"],
      ["docker", "exec", "db", "sh", "-c", "pg_dumpall"],
      ["docker", "run", "--rm", "-v", "demo_pgdata:/data:ro", H, "tar", "czf", "-", "-C", "/data", "."],
      ["docker", "run", "--rm", "--network", "container:web", H, "wget", "-q", "http://localhost/"],
    ]) expect(agentCommandAllowed(argv, false, H)).toBeNull();
  });
  it("refuses destructive or unexpected commands", () => {
    for (const argv of [
      ["sh", "-c", "rm -rf /"],
      ["docker", "volume", "rm", "demo_pgdata"],
      ["docker", "system", "prune", "-af"],
      ["docker", "compose", "down", "-v"],
      ["docker", "rm", "-f", "db"],
      ["docker", "run", "--rm", "alpine", "sh"],
      ["docker", "run", "--rm", "-v", "/:/host", H, "sh"],
      ["docker", "run", "--rm", "--privileged", H, "sh"],
    ]) expect(agentCommandAllowed(argv, false, H)).not.toBeNull();
  });
  it("read-only agents only allow discovery", () => {
    expect(agentCommandAllowed(["docker", "ps", "-a"], true, H)).toBeNull();
    expect(agentCommandAllowed(["docker", "compose", "pull", "web"], true, H)).not.toBeNull();
  });
  it("only compose-related files are accessible", () => {
    expect(isComposeRelatedFile("/srv/app/docker-compose.yml")).toBe(true);
    expect(isComposeRelatedFile("/srv/app/.env")).toBe(true);
    expect(isComposeRelatedFile("/srv/app/docker-compose.yml.patchpilot-run3.bak")).toBe(true);
    expect(isComposeRelatedFile("/etc/shadow")).toBe(false);
    expect(isComposeRelatedFile("/root/.ssh/id_ed25519")).toBe(false);
  });
});

const db: ContainerInfo = {
  id: "1", name: "demo-db-1", service: "db", image: "postgres:16.2-alpine", imageId: "", repoDigests: [], registry: "", repository: "postgres",
  tag: "16.2-alpine", state: "running", status: "", created: "", project: "demo", workingDir: "/srv/demo", configFiles: ["/srv/demo/compose.yml"],
  mounts: [{ type: "volume", name: "demo_pgdata", source: "", destination: "/var/lib/postgresql/data", rw: true }], envNames: [],
  networks: [], dependsOn: [], ports: ["127.0.0.1:15432->5432/tcp"], stateful: { kind: "postgres", reasons: [] },
};

describe("guard fixes for model mistakes", () => {
  it("rewrites host-published ports to container ports", () => {
    expect(containerUrl("http://127.0.0.1:15432/health", db)).toBe("http://localhost:5432/health");
    expect(containerUrl("http://localhost:5432/", db)).toBeNull();
    expect(containerUrl("https://example.com/", db)).toBeNull();
  });

  it("pins PGDATA for postgres 18+, strips stray fields, accepts reverse volume swap in rollback", () => {
    const plan: UpgradePlan = {
      summary: "", releaseNotesSummary: "", risk: "manual_steps", riskReason: "", targetTag: "19.0-alpine", breakingChanges: [], questions: [],
      steps: [
        { id: "s1", type: "backup", backupKind: "postgres", container: "demo-db-1", title: "dump", why: "", verify: "x" },
        { id: "s2", type: "edit_compose", service: "db", image: "postgres:19.0-alpine", volumeSwap: { from: "demo_pgdata", to: "demo_pgdata_19" }, questionId: "q1", url: "", title: "edit", why: "", verify: "x" },
        { id: "s3", type: "recreate", service: "db", title: "up", why: "", verify: "x" },
        { id: "s4", type: "restore", service: "db", backupStepId: "s1", title: "restore", why: "", verify: "x" },
      ],
      healthCheck: { type: "container_health", timeoutSec: 60 },
      rollback: [{ id: "r1", type: "edit_compose", service: "db", image: "postgres:16.2-alpine", volumeSwap: { from: "demo_pgdata_19", to: "demo_pgdata" }, title: "back", why: "", verify: "x" }],
      assumptions: [],
    };
    const r = guardPlan(plan, { container: db, stack: [db], fromTag: "16.2-alpine", toTag: "19.0-alpine", updateKind: "major", evidence: [] });
    expect(r.issues.filter((i) => i.level === "error")).toEqual([]);
    const edit = r.plan.steps.find((s) => s.id === "s2")!;
    expect(edit.envSet).toEqual([{ name: "PGDATA", value: "/var/lib/postgresql/data" }]);
    expect(edit.questionId).toBeUndefined();
    expect(edit.url).toBeUndefined();
  });
});
