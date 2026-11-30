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
  async run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
    const cmd = argv.join(" ");
    this.commands.push(cmd);
    if (opts.stdoutFile) fs.writeFileSync(opts.stdoutFile, "backup-bytes");
    if (cmd.includes("compose") && cmd.includes(" version")) return { code: 0, stdout: "v2", stderr: "" };
    if (cmd.startsWith("docker ps")) {
      const svc = /com\.docker\.compose\.service=(\w+)/.exec(cmd)?.[1];
      return { code: 0, stdout: `demo-${svc}-1\n`, stderr: "" };
    }
    if (cmd.includes(" up -d ")) {
      // Recreate: the container now runs whatever the compose file says.
      const svc = argv.at(-1)!;
      const m = new RegExp(`${svc}:\\n    image: "?([^"\\s]+)`).exec(this.files.get("/srv/demo/docker-compose.yml")!);
      if (m) this.images[`demo-${svc}-1`] = m[1]!;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "docker" && argv[1] === "inspect") {
      const name = argv[2]!;
      return { code: 0, stdout: JSON.stringify([{ Image: "sha256:abcdef0123456789", Config: { Image: this.images[name] }, RestartCount: 0,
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
    expect(t.host.commands.at(-3)).toMatch(/up -d --no-deps db$/);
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
