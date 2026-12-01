import { describe, expect, it } from "vitest";
import fs from "node:fs";

import os from "node:os";
import path from "node:path";
import { Executor, type RunState } from "../src/server/exec/executor.js";
import type { Host, RunOptions, RunResult } from "../src/server/host/host.js";
import type { ContainerInfo, PlanStep, RunLogLine, StepStatus, UpgradePlan } from "../src/server/shared/types.js";

const COMPOSE = `services:
  db:
    image: "postgres:16.2-alpine"
    volumes:
      - pgdata:/var/lib/postgresql/data
  web:
    image: traefik/whoami:v1.10.0 # pinned
volumes:
  pgdata:
`;

/** In-memory Docker host: records commands and answers like the docker CLI would. */
class FakeHost implements Host {
  label = "fake";
  files = new Map<string, string>([["/srv/demo/docker-compose.yml", COMPOSE]]);
  commands: string[] = [];
  health: Record<string, string> = { "demo-web-1": "healthy", "demo-db-1": "healthy" };
  images: Record<string, string> = { "demo-web-1": "traefik/whoami:v1.10.0", "demo-db-1": "postgres:16.2-alpine" };
  /** tag -> image ID, like the local image store. */
  tags: Record<string, string> = { "traefik/whoami:v1.10.0": "sha256:whoami-1100", "postgres:16.2-alpine": "sha256:pg-162", "traefik/whoami:latest": "sha256:whoami-old" };
  /** container -> image ID it was created from. */
  running: Record<string, string> = {};
  /** What `pull` does to a tag (simulates a floating tag moving). */
  pullMoves: Record<string, string> = {};
  async run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    const cmd = argv.join(" ");
    this.commands.push(cmd);
    if (opts.stdoutFile) fs.writeFileSync(opts.stdoutFile, "backup-bytes");
    if (cmd.includes("compose") && cmd.includes(" version")) return { code: 0, stdout: "v2", stderr: "" };
    if (cmd.startsWith("docker ps")) {
      const svc = /com\.docker\.compose\.service=(\w+)/.exec(cmd)?.[1];
      return { code: 0, stdout: `demo-${svc}-1\n`, stderr: "" };
    }
    if (cmd.includes(" pull ")) {
      for (const [tag, id] of Object.entries(this.pullMoves)) this.tags[tag] = id;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "tag") {
      this.tags[argv[3]!] = argv[2]!;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd.includes(" up -d ")) {
      // Recreate: each service now runs whatever its compose image tag points at.
      for (const svc of argv.slice(argv.indexOf("--no-deps") + 1)) {
        const m = new RegExp(`${svc}:\\n    image: "?([^"\\s]+)`).exec(this.files.get("/srv/demo/docker-compose.yml")!);
        if (m) {
          this.images[`demo-${svc}-1`] = m[1]!;
          this.running[`demo-${svc}-1`] = this.tags[m[1]!] ?? `sha256:new-${m[1]}`;
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") {
      const name = argv[2]!;
      const id = this.running[name] ?? this.tags[this.images[name]!] ?? "sha256:unknown";
      return { code: 0, stdout: JSON.stringify([{ Image: id, Config: { Image: this.images[name] }, RestartCount: 0,
        State: { Status: "running", Health: { Status: this.health[name], Log: [{ Output: "probe failed" }] } } }]), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  async readFile(p: string) {
    const f = this.files.get(p);
    if (f === undefined) throw new Error("ENOENT");
    return f;
  }
  async writeFile(p: string, c: string) {
    this.files.set(p, c);
  }
  async exists(p: string) {
    return this.files.has(p);
  }
  localPath(p: string) {
    return p;
  }
  async fileSize(p: string) {
    return fs.existsSync(p) ? fs.statSync(p).size : -1;
  }
  async mkdirp(p: string) {
    fs.mkdirSync(p, { recursive: true });
  }
}

const base = { imageId: "", repoDigests: [], registry: "", state: "running", status: "", created: "", project: "demo", workingDir: "/srv/demo",
  configFiles: ["/srv/demo/docker-compose.yml"], envNames: [], networks: [], dependsOn: [], ports: [] };
const db: ContainerInfo = { ...base, id: "1", name: "demo-db-1", service: "db", image: "postgres:16.2-alpine", repository: "postgres", tag: "16.2-alpine",
  mounts: [{ type: "volume", name: "demo_pgdata", source: "", destination: "/var/lib/postgresql/data", rw: true }], stateful: { kind: "postgres", reasons: [] } };
const web: ContainerInfo = { ...base, id: "2", name: "demo-web-1", service: "web", image: "traefik/whoami:v1.10.0", repository: "traefik/whoami", tag: "v1.10.0",
  mounts: [], stateful: { kind: null, reasons: [] } };

const s = (x: Partial<PlanStep> & Pick<PlanStep, "id" | "type">): PlanStep => ({ title: x.type, why: "", verify: "ok", ...x });

function plan(steps: PlanStep[]): UpgradePlan {
  return { summary: "", releaseNotesSummary: "", risk: "needs_backup", riskReason: "", targetTag: "", breakingChanges: [], questions: [],
    steps, healthCheck: { type: "container_health", timeoutSec: 5 }, rollback: [], assumptions: [] };
}

function setup(container: ContainerInfo, steps: PlanStep[]) {
  const host = new FakeHost();
  const logs: Array<Omit<RunLogLine, "seq" | "ts">> = [];
  const statuses: Record<string, StepStatus> = {};
  let saved: RunState | null = null;
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-exec-"));
  const ex = new Executor({
    host, runId: 1, plan: plan(steps), container, stack: [db, web], answers: {}, backupDir, helperImage: "alpine:3.21",
    log: (l) => logs.push(l), setStep: (id, st) => (statuses[id] = st), saveState: (st) => (saved = st), pollMs: 1, sleep: async () => {},
  });
  return { host, ex, logs, statuses, saved: () => saved, backupDir };
}

describe("Executor", () => {
  it("edits compose preserving formatting, pulls, recreates and verifies", async () => {
    const t = setup(web, [
      s({ id: "s1", type: "edit_compose", service: "web", image: "traefik/whoami:v1.10.4" }),
      s({ id: "s2", type: "pull", service: "web" }),
      s({ id: "s3", type: "recreate", service: "web" }),
      s({ id: "s4", type: "wait_healthy", service: "web", timeoutSec: 5 }),
    ]);
    await t.ex.run();
    const file = t.host.files.get("/srv/demo/docker-compose.yml")!;
    expect(file).toContain("image: traefik/whoami:v1.10.4 # pinned");
    expect(file).toContain('image: "postgres:16.2-alpine"');
    expect(t.host.files.get("/srv/demo/docker-compose.yml.patchpilot-run1.bak")).toBe(COMPOSE);
    expect(t.host.commands).toContain("docker compose -p demo --project-directory /srv/demo -f /srv/demo/docker-compose.yml pull web");
    expect(t.host.commands.some((c) => c.endsWith("up -d --no-deps web"))).toBe(true);
    expect(Object.values(t.statuses).every((x) => x === "ok")).toBe(true);
  });

  it("backs up databases and volumes to files", async () => {
    const t = setup(db, [
      s({ id: "b1", type: "backup", container: "demo-db-1", backupKind: "postgres" }),
      s({ id: "b2", type: "backup", container: "demo-db-1", backupKind: "volume", volume: "demo_pgdata" }),
    ]);
    await t.ex.run();
    expect(t.ex.state.backups.map((b) => b.kind)).toEqual(["postgres", "volume"]);
    expect(t.ex.state.backups.every((b) => fs.existsSync(b.file) && b.bytes > 0)).toBe(true);
    // The DB is stopped for a consistent volume archive and started again.
    const stopIdx = t.host.commands.findIndex((c) => c.startsWith("docker stop"));
    const tarIdx = t.host.commands.findIndex((c) => c.includes("tar czf"));
    const startIdx = t.host.commands.findIndex((c) => c.startsWith("docker start"));
    expect(stopIdx).toBeLessThan(tarIdx);
    expect(tarIdx).toBeLessThan(startIdx);
    expect(t.host.commands.some((c) => c.includes("pg_dumpall"))).toBe(true);
  });

  it("rolls back files, data and containers when the health check fails", async () => {
    const t = setup(db, [
      s({ id: "b1", type: "backup", container: "demo-db-1", backupKind: "volume", volume: "demo_pgdata" }),
      s({ id: "s1", type: "edit_compose", service: "db", image: "postgres:16.4-alpine" }),
      s({ id: "s2", type: "recreate", service: "db" }),
      s({ id: "s3", type: "wait_healthy", service: "db", timeoutSec: 5 }),
    ]);
    t.host.health["demo-db-1"] = "unhealthy";
    await expect(t.ex.run()).rejects.toThrow(/unhealthy/);
    expect(t.statuses.s3).toBe("failed");
    expect(t.ex.state.rollbackAvailable).toBe(true);

    t.host.health["demo-db-1"] = "healthy";
    await t.ex.rollback("health check failed");
    expect(t.host.files.get("/srv/demo/docker-compose.yml")).toBe(COMPOSE);
    const restore = t.host.commands.find((c) => c.includes("find /data -mindepth 1 -delete && tar xzf"));
    expect(restore).toBeTruthy();
    // A safety archive of the current contents is taken before restoring.
    const restoreIdx = t.host.commands.indexOf(restore!);
    expect(t.host.commands.slice(0, restoreIdx).filter((c) => c.includes("tar czf")).length).toBe(2);
    expect(t.host.commands.some((c) => /up -d --no-deps db$/.test(c))).toBe(true);
    expect(t.host.images["demo-db-1"]).toBe("postgres:16.2-alpine");
  });

  it("refuses destructive steps even if they bypass the planner", async () => {
    const t = setup(web, [s({ id: "x", type: "exec", container: "demo-web-1", command: ["sh", "-c", "docker volume rm demo_pgdata"] })]);
    await expect(t.ex.run()).rejects.toThrow(/Refusing/);
    expect(t.host.commands.length).toBe(0);
  });

  it("substitutes answers and masks secrets in logs", async () => {
    const t = setup(web, [s({ id: "e", type: "exec", container: "demo-web-1", command: ["sh", "-c", "echo {{answer:q1}}"] })]);
    (t.ex as any).d.answers = { q1: "s3cr3t-value" };
    (t.ex as any).d.plan.questions = [{ id: "q1", prompt: "", kind: "secret", why: "" }];
    await t.ex.run();
    expect(t.host.commands.some((c) => c.includes("s3cr3t-value"))).toBe(true);
    expect(t.logs.some((l) => l.line.includes("s3cr3t-value"))).toBe(false);
  });
});

describe("Executor rollback with floating tags", () => {
  it("re-points a moved :latest tag at the previous image before recreating", async () => {
    const t = setup(web, [
      s({ id: "p", type: "pull", service: "web" }),
      s({ id: "r", type: "recreate", service: "web" }),
      s({ id: "w", type: "wait_healthy", service: "web", timeoutSec: 1 }),
    ]);
    // The compose file uses :latest; the pull moves :latest to a new image.
    t.host.files.set("/srv/demo/docker-compose.yml", COMPOSE.replace("traefik/whoami:v1.10.0", "traefik/whoami:latest"));
    t.host.images["demo-web-1"] = "traefik/whoami:latest";
    t.host.pullMoves = { "traefik/whoami:latest": "sha256:whoami-new" };
    t.host.health["demo-web-1"] = "unhealthy";
    await expect(t.ex.run()).rejects.toThrow(/unhealthy/);
    expect(t.host.running["demo-web-1"]).toBe("sha256:whoami-new");
    expect(t.ex.state.previousImages.web).toEqual({ ref: "traefik/whoami:latest", id: "sha256:whoami-old" });

    t.host.health["demo-web-1"] = "healthy";
    await t.ex.rollback("health check failed");
    expect(t.host.commands).toContain("docker tag sha256:whoami-old traefik/whoami:latest");
    expect(t.host.running["demo-web-1"]).toBe("sha256:whoami-old");
  });

  it("fails the rollback loudly if the old image is not what ends up running", async () => {
    const t = setup(web, [s({ id: "r", type: "recreate", service: "web" })]);
    t.host.files.set("/srv/demo/docker-compose.yml", COMPOSE.replace("traefik/whoami:v1.10.0", "traefik/whoami:latest"));
    t.host.images["demo-web-1"] = "traefik/whoami:latest";
    await t.ex.run().catch(() => {});
    t.ex.state.previousImages.web = { ref: "traefik/whoami:latest", id: "sha256:gone" };
    t.ex.state.rollbackAvailable = true;
    // Simulate `docker tag` silently not taking effect.
    const orig = t.host.run.bind(t.host);
    t.host.run = async (argv: string[], o?: RunOptions) => (argv[1] === "tag" ? { code: 0, stdout: "", stderr: "" } : orig(argv, o));
    await expect(t.ex.rollback("test")).rejects.toThrow(/not on their previous images/);
  });
});

describe("Restore points", () => {
  const stackSteps = () => [
    s({ id: "e1", type: "edit_compose", service: "web", image: "traefik/whoami:v1.10.4" }),
    s({ id: "p1", type: "pull", service: "web" }),
    s({ id: "r1", type: "recreate", service: "web" }),
    s({ id: "w1", type: "wait_healthy", service: "web", timeoutSec: 1 }),
    s({ id: "b1", type: "backup", container: "demo-db-1", backupKind: "volume", volume: "demo_pgdata" }),
    s({ id: "e2", type: "edit_compose", service: "db", image: "postgres:16.4-alpine" }),
    s({ id: "r2", type: "recreate", service: "db" }),
    s({ id: "w2", type: "wait_healthy", service: "db", timeoutSec: 1 }),
  ];

  it("saves a restore point after each service passes its health check", async () => {
    const t = setup(web, stackSteps());
    await t.ex.run();
    expect(t.ex.state.checkpoints.map((c) => c.stepId)).toEqual(["w1", "w2"]);
    expect(t.ex.state.checkpoints[0]!.recreated).toEqual(["web"]);
    expect(t.ex.restorePoint).toBeNull(); // nothing changed after the last one
  });

  it("keeps the upgraded service and undoes only what came after the restore point", async () => {
    const t = setup(web, stackSteps());
    t.host.health["demo-db-1"] = "unhealthy";
    await expect(t.ex.run()).rejects.toThrow(/unhealthy/);
    expect(t.ex.restorePoint?.stepId).toBe("w1");
    expect(t.ex.restorePointBlocker()).toBeNull();

    t.host.health["demo-db-1"] = "healthy";
    const before = t.host.commands.length;
    const cp = await t.ex.rollbackToCheckpoint("db did not start");
    expect(cp.stepId).toBe("w1");
    const file = t.host.files.get("/srv/demo/docker-compose.yml")!;
    expect(file).toContain("image: traefik/whoami:v1.10.4"); // kept
    expect(file).toContain('image: "postgres:16.2-alpine"'); // undone
    const after = t.host.commands.slice(before);
    expect(after.some((c) => c.includes("find /data -mindepth 1 -delete && tar xzf"))).toBe(true); // db data restored
    expect(after.some((c) => /up -d --no-deps db$/.test(c))).toBe(true);
    expect(after.some((c) => /up -d --no-deps.*\bweb\b/.test(c))).toBe(false); // web left alone
    expect(t.host.images["demo-db-1"]).toBe("postgres:16.2-alpine");
    expect(t.host.images["demo-web-1"]).toBe("traefik/whoami:v1.10.4");
    expect(t.ex.state.recreated).toEqual(["web"]);
    expect(t.ex.state.rollbackAvailable).toBe(true); // a full rollback of the kept part is still possible
  });

  it("refuses to return to a restore point when changed data has no backup from that point", async () => {
    const t = setup(db, [
      s({ id: "b1", type: "backup", container: "demo-db-1", backupKind: "volume", volume: "demo_pgdata" }),
      s({ id: "e1", type: "edit_compose", service: "db", image: "postgres:16.3-alpine" }),
      s({ id: "r1", type: "recreate", service: "db" }),
      s({ id: "w1", type: "wait_healthy", service: "db", timeoutSec: 1 }),
      // Second hop on the same database without a fresh backup.
      s({ id: "e2", type: "edit_compose", service: "db", image: "postgres:16.4-alpine" }),
      s({ id: "r2", type: "recreate", service: "db" }),
      s({ id: "w2", type: "wait_healthy", service: "db", timeoutSec: 1 }),
    ]);
    let calls = 0;
    const orig = t.host.run.bind(t.host);
    t.host.run = async (argv: string[], o?: RunOptions) => {
      if (argv[1] === "inspect" && argv[2] === "demo-db-1" && t.host.images["demo-db-1"] === "postgres:16.4-alpine") calls++;
      if (calls > 0) t.host.health["demo-db-1"] = "unhealthy";
      return orig(argv, o);
    };
    await expect(t.ex.run()).rejects.toThrow(/unhealthy/);
    expect(t.ex.restorePoint?.stepId).toBe("w1");
    expect(t.ex.restorePointBlocker()).toMatch(/no backup from the restore point/);
    await expect(t.ex.rollbackToCheckpoint("x")).rejects.toThrow(/Cannot go back/);
  });
});

import { compareFingerprints, parseFingerprint } from "../src/server/exec/executor.js";

describe("Data checks after a database restore", () => {
  it("parses psql and mysql fingerprint output", () => {
    expect(parseFingerprint("postgres.#indexes|0\napp.public.t1|42\napp.s2.t2|2\n")).toEqual({ "postgres.#indexes": 0, "app.public.t1": 42, "app.s2.t2": 2 });
    expect(parseFingerprint("shop.orders\t3\n\nnoise line\n")).toEqual({ "shop.orders": 3 });
  });

  it("reports missing tables and changed row counts; fewer indexes only as a note", () => {
    const before = { "app.public.t1": 42, "app.public.t2": 5, "app.#indexes": 3 };
    expect(compareFingerprints(before, { "app.public.t1": 42, "app.public.t2": 5, "app.#indexes": 3 })).toEqual({ lost: [], notes: [] });
    const r = compareFingerprints(before, { "app.public.t1": 41, "app.#indexes": 2, "app.public.extra": 1 });
    expect(r.lost).toEqual(["app.public.t1 has 41 rows instead of 42", "app.public.t2 is missing"]);
    expect(r.notes).toEqual(["app: 3 indexes before, 2 after"]);
  });

  it("fails the restore step when the restored data does not match the dump", async () => {
    const t = setup(db, [
      s({ id: "d", type: "backup", container: "demo-db-1", backupKind: "postgres" }),
      s({ id: "r", type: "restore", container: "demo-db-1", backupStepId: "d" }),
    ]);
    let restored = false;
    const orig = t.host.run.bind(t.host);
    t.host.run = async (argv: string[], o?: RunOptions) => {
      const cmd = argv.join(" ");
      if (cmd.includes("pg_stat_user_tables")) return { code: 0, stdout: restored ? "app.public.t1|41\napp.#indexes|1\n" : "app.public.t1|42\napp.#indexes|1\n", stderr: "" };
      if (cmd.includes("psql -q")) restored = true;
      return orig(argv, o);
    };
    await expect(t.ex.run()).rejects.toThrow(/does not match the dump: app\.public\.t1 has 41 rows instead of 42/);
    expect(t.ex.state.backups[0]!.fingerprint).toEqual({ "app.public.t1": 42, "app.#indexes": 1 });
  });

  it("passes and says so when every table is back", async () => {
    const t = setup(db, [
      s({ id: "d", type: "backup", container: "demo-db-1", backupKind: "postgres" }),
      s({ id: "r", type: "restore", container: "demo-db-1", backupStepId: "d" }),
    ]);
    const orig = t.host.run.bind(t.host);
    t.host.run = async (argv: string[], o?: RunOptions) =>
      argv.join(" ").includes("pg_stat_user_tables") ? { code: 0, stdout: "app.public.t1|42\napp.public.t2|1000\n", stderr: "" } : orig(argv, o);
    await t.ex.run();
    expect(t.logs.some((l) => /Data check passed: all 2 tables and 1,042 rows are back/.test(l.line))).toBe(true);
  });
});
