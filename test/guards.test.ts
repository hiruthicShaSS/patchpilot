import { describe, expect, it } from "vitest";
import { citationVerified, guardPlan, type PlanContext } from "../src/server/plan/guards.js";
import type { ContainerInfo, PlanStep, UpgradePlan } from "../src/server/shared/types.js";

const mk = (over: Partial<ContainerInfo>): ContainerInfo => ({
  id: "1", name: "x", image: "x:1", imageId: "", repoDigests: [], registry: "registry-1.docker.io", repository: "x", tag: "1",
  state: "running", status: "", created: "", project: "demo", workingDir: "/srv/demo", configFiles: ["/srv/demo/docker-compose.yml"],
  mounts: [], envNames: [], networks: [], dependsOn: [], ports: [], stateful: { kind: null, reasons: [] }, ...over,
});

const db = mk({ name: "demo-db-1", service: "db", image: "postgres:16.2-alpine", repository: "postgres", tag: "16.2-alpine",
  mounts: [{ type: "volume", name: "demo_pgdata", source: "/var/lib/docker/volumes/demo_pgdata/_data", destination: "/var/lib/postgresql/data", rw: true }],
  stateful: { kind: "postgres", reasons: ["db"] } });
const web = mk({ name: "demo-web-1", service: "web", image: "traefik/whoami:v1.10.0", repository: "traefik/whoami", tag: "v1.10.0" });

const evidence = [{ kind: "github_release" as const, title: "v1.10.4", url: "https://github.com/traefik/whoami/releases/tag/v1.10.4", text: "## Changes\n- The `--port` flag was renamed to `--listen`. Update your command.\n- Fix logging" }];

const step = (s: Partial<PlanStep> & Pick<PlanStep, "id" | "type">): PlanStep => ({ title: s.type, why: "", verify: "ok", ...s });

const basePlan = (over: Partial<UpgradePlan> = {}): UpgradePlan => ({
  summary: "", releaseNotesSummary: "", risk: "safe", riskReason: "", targetTag: "v1.10.4", breakingChanges: [], questions: [],
  steps: [
    step({ id: "s1", type: "edit_compose", service: "web", image: "traefik/whoami:v1.10.4" }),
    step({ id: "s2", type: "pull", service: "web" }),
    step({ id: "s3", type: "recreate", service: "web" }),
    step({ id: "s4", type: "wait_healthy", container: "demo-web-1" }),
  ],
  healthCheck: { type: "container_health", timeoutSec: 60 },
  rollback: [step({ id: "r1", type: "edit_compose", service: "web", image: "traefik/whoami:v1.10.0" }), step({ id: "r2", type: "recreate", service: "web" })],
  assumptions: [], ...over,
});

const ctxWeb: PlanContext = { container: web, stack: [db, web], fromTag: "v1.10.0", toTag: "v1.10.4", updateKind: "patch", evidence };
const ctxDb = (to: string): PlanContext => ({ container: db, stack: [db, web], fromTag: "16.2-alpine", toTag: to, updateKind: to.startsWith("16") ? "minor" : "major", evidence: [] });

describe("guardPlan", () => {
  it("accepts a clean plan", () => {
    const r = guardPlan(basePlan(), ctxWeb);
    expect(r.blocked).toBe(false);
    expect(r.issues.filter((i) => i.level === "error")).toEqual([]);
  });

  it.each([
    ["docker volume rm demo_pgdata"],
    ["rm -rf /var/lib/postgresql/data"],
    ["rm -fr /data"],
    ["docker compose down -v"],
    ["docker system prune -af --volumes"],
    ["psql -c 'DROP DATABASE app'"],
    ["redis-cli FLUSHALL"],
  ])("rejects destructive command: %s", (cmd) => {
    const p = basePlan();
    p.steps.splice(2, 0, step({ id: "x", type: "exec", container: "demo-web-1", command: ["sh", "-c", cmd] }));
    const r = guardPlan(p, ctxWeb);
    expect(r.blocked).toBe(true);
  });

  it("does not trip on prose that mentions forbidden commands", () => {
    const p = basePlan();
    p.steps[0]!.why = "We never run docker compose down -v or prune volumes.";
    expect(guardPlan(p, ctxWeb).blocked).toBe(false);
  });

  it("marks exec steps as requiring approval and raises risk", () => {
    const p = basePlan();
    p.steps.splice(3, 0, step({ id: "m", type: "exec", container: "demo-web-1", command: ["/whoami", "--version"] }));
    const r = guardPlan(p, ctxWeb);
    expect(r.plan.steps.find((s) => s.id === "m")!.requiresApproval).toBe(true);
    expect(r.plan.risk).toBe("manual_steps");
  });

  it("inserts backups before data-affecting steps on stateful containers", () => {
    const p = basePlan({
      targetTag: "16.4-alpine",
      steps: [step({ id: "s1", type: "edit_compose", service: "db", image: "postgres:16.4-alpine" }), step({ id: "s2", type: "recreate", service: "db" })],
      rollback: [step({ id: "r1", type: "edit_compose", service: "db", image: "postgres:16.2-alpine" })],
    });
    const r = guardPlan(p, ctxDb("16.4-alpine"));
    const types = r.plan.steps.map((s) => `${s.type}${s.backupKind ? ":" + s.backupKind : ""}`);
    expect(types.indexOf("backup:postgres")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("backup:volume")).toBeLessThan(types.indexOf("recreate"));
    expect(types.indexOf("pull")).toBeLessThan(types.indexOf("recreate"));
    expect(types).toContain("wait_healthy");
    expect(r.plan.risk).toBe("needs_backup");
    expect(r.blocked).toBe(false);
  });

  it("forces manual_steps and dump/restore for database major upgrades", () => {
    const p = basePlan({
      targetTag: "17.0-alpine",
      steps: [step({ id: "s1", type: "edit_compose", service: "db", image: "postgres:17.0-alpine" }), step({ id: "s2", type: "recreate", service: "db" })],
    });
    const r = guardPlan(p, ctxDb("17.0-alpine"));
    expect(r.plan.risk).toBe("manual_steps");
    expect(r.blocked).toBe(true); // no volume swap / restore
    expect(r.plan.steps.some((s) => s.type === "backup" && s.backupKind === "postgres")).toBe(true);

    const good = basePlan({
      targetTag: "17.0-alpine",
      steps: [
        step({ id: "b1", type: "backup", container: "demo-db-1", backupKind: "postgres" }),
        step({ id: "b2", type: "backup", container: "demo-db-1", backupKind: "volume", volume: "demo_pgdata" }),
        step({ id: "s1", type: "edit_compose", service: "db", image: "postgres:17.0-alpine", volumeSwap: { from: "pgdata", to: "pgdata_17" } }),
        step({ id: "s2", type: "pull", service: "db" }),
        step({ id: "s3", type: "recreate", service: "db" }),
        step({ id: "s4", type: "wait_healthy", service: "db" }),
        step({ id: "s5", type: "restore", service: "db", backupStepId: "b1" }),
      ],
    });
    const ok = guardPlan(good, ctxDb("17.0-alpine"));
    expect(ok.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(ok.plan.risk).toBe("manual_steps");
  });

  it("refuses to swap the image repository", () => {
    const p = basePlan();
    p.steps[0]!.image = "evil/whoami:v1.10.4";
    expect(guardPlan(p, ctxWeb).blocked).toBe(true);
  });

  it("rejects targets outside the stack and placeholder secrets", () => {
    const p = basePlan();
    p.steps.push(step({ id: "z", type: "recreate", service: "vaultwarden" }));
    expect(guardPlan(p, ctxWeb).blocked).toBe(true);
    const q = basePlan();
    q.steps[0]!.envSet = [{ name: "API_KEY", value: "<your-api-key>" }];
    expect(guardPlan(q, ctxWeb).blocked).toBe(true);
    const ok = basePlan({ questions: [{ id: "q1", prompt: "API key?", kind: "secret", why: "new required var" }] });
    ok.steps[0]!.envSet = [{ name: "API_KEY", value: "{{answer:q1}}" }];
    expect(guardPlan(ok, ctxWeb).blocked).toBe(false);
  });

  it("fills missing verification and rollback", () => {
    const p = basePlan({ rollback: [] });
    p.steps[1]!.verify = "";
    const r = guardPlan(p, ctxWeb);
    expect(r.plan.steps[1]!.verify).not.toBe("");
    expect(r.plan.rollback.length).toBeGreaterThan(0);
    expect(r.issues.some((i) => i.level === "fixed")).toBe(true);
  });

  it("blocks containers that are not compose-managed", () => {
    const loose = { ...web, project: undefined, configFiles: [] };
    expect(guardPlan(basePlan(), { ...ctxWeb, container: loose, stack: [loose] }).blocked).toBe(true);
  });
});

describe("citations", () => {
  it("verifies excerpts against evidence", () => {
    expect(citationVerified({ url: evidence[0]!.url, excerpt: "The `--port` flag was renamed to `--listen`." }, evidence)).toBe(true);
    expect(citationVerified({ url: evidence[0]!.url, excerpt: "Dropped support for ARM entirely" }, evidence)).toBe(false);
    expect(citationVerified({ url: "https://made.up/notes", excerpt: "The `--port` flag was renamed" }, evidence)).toBe(false);
  });
  it("downgrades risk when an applicable breaking change is uncited", () => {
    const p = basePlan({ breakingChanges: [{ title: "x", appliesToThisSetup: true, why: "", citation: { url: "https://nope", excerpt: "invented text here" } }] });
    const r = guardPlan(p, ctxWeb);
    expect(r.plan.breakingChanges[0]!.verified).toBe(false);
    expect(r.plan.risk).toBe("needs_backup");
  });
});

describe("stack plans", () => {
  it("requires edit, pull, recreate and a health check for every target, and a rollback for each", () => {
    const ctx: PlanContext = {
      container: db, stack: [db, web], fromTag: "16.2-alpine", toTag: "16.4-alpine", updateKind: "minor", evidence: [],
      targets: [
        { container: db, fromTag: "16.2-alpine", toTag: "16.4-alpine", updateKind: "minor" },
        { container: web, fromTag: "v1.10.0", toTag: "v1.10.4", updateKind: "patch" },
      ],
    };
    // The model only handled the database.
    const p = basePlan({
      targetTag: "16.4-alpine",
      steps: [step({ id: "s1", type: "edit_compose", service: "db", image: "postgres:16.4-alpine" }), step({ id: "s2", type: "recreate", service: "db" })],
      rollback: [],
    });
    const r = guardPlan(p, ctx);
    expect(r.blocked).toBe(false);
    const forWeb = r.plan.steps.filter((s) => s.container === "demo-web-1").map((s) => s.type);
    expect(forWeb).toEqual(["edit_compose", "pull", "recreate", "wait_healthy"]);
    expect(r.plan.steps.find((s) => s.container === "demo-web-1" && s.type === "edit_compose")!.image).toBe("traefik/whoami:v1.10.4");
    // Backups of the database come before its recreate.
    const types = r.plan.steps.map((s) => `${s.container}:${s.type}`);
    expect(types.indexOf("demo-db-1:backup")).toBeLessThan(types.indexOf("demo-db-1:recreate"));
    expect(r.plan.rollback.filter((s) => s.type === "edit_compose").map((s) => s.image)).toEqual(["postgres:16.2-alpine", "traefik/whoami:v1.10.0"]);
    expect(new Set(r.plan.steps.map((s) => s.id)).size).toBe(r.plan.steps.length);
  });
});

describe("citations across overlapping URLs", () => {
  it("checks the exact page even when a parent URL was gathered first", () => {
    const ev = [
      { kind: "docs" as const, title: "home", url: "https://redis.io/", text: "Redis home page" },
      { kind: "web" as const, title: "notes", url: "https://redis.io/docs/7-4/", text: "- #13108 Lua: LRU eviction for scripts generated with EVAL." },
    ];
    expect(citationVerified({ url: "https://redis.io/docs/7-4/", excerpt: "#13108 Lua: LRU eviction for scripts generated with EVAL." }, ev)).toBe(true);
    expect(citationVerified({ url: "https://redis.io/docs/7-4/?utm_source=x", excerpt: "#13108 Lua: LRU eviction for scripts generated with EVAL." }, ev)).toBe(true);
    expect(citationVerified({ url: "https://redis.io/docs/7-4/", excerpt: "Something that is not in the notes at all" }, ev)).toBe(false);
  });
});
