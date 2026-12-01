/**
 * End-to-end check of automatic updates, restore points and the database data check against a real
 * Docker engine, without any AI calls. Uses its own data directory and only touches the pp-feat stack.
 *
 *   docker compose -f e2e/stacks/feat/docker-compose.yml up -d
 *   docker exec pp-feat-db-1 psql -U postgres -d app -c "create table orders(id serial primary key, item text); insert into orders(item) select g::text from generate_series(1,500) g"
 *   PATCHPILOT_DATA_DIR=<tmp> PATCHPILOT_SECRET=e2e npx tsx e2e/features.ts
 */
import { execFileSync } from "node:child_process";
import { createPlan, ensureSelfHostedAccount, getRun, getRunLogs, latestScan, updatePlan } from "../src/server/db.js";
import { scan } from "../src/server/scanner.js";
import { autoApply } from "../src/server/autoapply.js";
import { approveAndRun, decide, waitForRun } from "../src/server/runs.js";
import { guardPlan, type PlanContext } from "../src/server/plan/guards.js";
import { withTag } from "../src/server/registry/ref.js";
import type { PlanStep, UpgradePlan } from "../src/server/shared/types.js";

const sh = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const imageOf = (svc: string) => sh(["inspect", "--format", "{{.Config.Image}}", `pp-feat-${svc}-1`]);
const rows = () => sh(["exec", "pp-feat-db-1", "psql", "-U", "postgres", "-d", "app", "-Atc", "select count(*) from orders"]);
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) process.exitCode = 1;
};

const { hostId } = ensureSelfHostedAccount();
const feat = () => (latestScan(hostId)?.containers ?? []).filter((c) => c.project === "pp-feat");

// ---------- 1. automatic updates (labels: patchpilot.auto=patch on pp-feat only) ----------
await scan(hostId);
for (const c of feat()) console.log(`scan: ${c.service} ${c.tag} -> ${c.update.status} ${c.update.kind ?? ""} ${c.update.targetTag ?? ""} published=${c.update.targetPublishedAt ?? "?"} sec=${c.update.security?.advisories.length ?? 0}`);
const auto = await autoApply(hostId);
console.log("auto:", JSON.stringify(auto, null, 1));
ok(imageOf("web") !== "traefik/whoami:v1.10.0", `web was updated automatically (now ${imageOf("web")})`);
ok(imageOf("cache") === "redis:7.2.4-alpine", `cache upgrade failed its health check and was rolled back (now ${imageOf("cache")})`);
ok(imageOf("db") === "postgres:16.2-alpine", "db (a minor update) was left alone under the patch policy");
ok(auto.failed.some((f) => f.startsWith("pp-feat-cache-1")), "the failed cache update is reported");

// ---------- 2. restore point: db major upgrade succeeds, cache fails -> keep what worked ----------
await scan(hostId);
const stack = feat();
const db = stack.find((c) => c.service === "db")!;
const cache = stack.find((c) => c.service === "cache")!;
const cacheTo = cache.update.targetTag!;
const dbTo = "17.6-alpine";
const before = rows();
const s = (x: Partial<PlanStep> & Pick<PlanStep, "id" | "type">): PlanStep => ({ title: x.type, why: "e2e", verify: "", ...x });
const draft: UpgradePlan = {
  summary: "e2e: Postgres 16 -> 17 by dump and restore, then a Redis update that fails.", releaseNotesSummary: "", risk: "manual_steps", riskReason: "e2e",
  targetTag: "", breakingChanges: [], questions: [], assumptions: [], rollback: [], healthCheck: { type: "container_health", timeoutSec: 60 },
  steps: [
    s({ id: "dump", type: "backup", service: "db", backupKind: "postgres", title: "Dump all databases" }),
    s({ id: "vol", type: "backup", service: "db", backupKind: "volume", volume: db.mounts.find((m) => m.name)!.name, title: "Archive the data volume" }),
    s({ id: "e1", type: "edit_compose", service: "db", image: withTag(db.image, dbTo), volumeSwap: { from: "pgdata", to: "pgdata_17" }, title: "Postgres 17 on a new volume" }),
    s({ id: "p1", type: "pull", service: "db" }),
    s({ id: "r1", type: "recreate", service: "db" }),
    s({ id: "w1", type: "wait_healthy", service: "db", timeoutSec: 90 }),
    s({ id: "rs", type: "restore", service: "db", backupStepId: "dump", title: "Restore the dump into Postgres 17" }),
    s({ id: "w2", type: "wait_healthy", service: "db", timeoutSec: 60, title: "Postgres 17 healthy with data" }),
    s({ id: "e2", type: "edit_compose", service: "cache", image: withTag(cache.image, cacheTo) }),
    s({ id: "p2", type: "pull", service: "cache" }),
    s({ id: "r2", type: "recreate", service: "cache" }),
    s({ id: "w3", type: "wait_healthy", service: "cache", timeoutSec: 20 }),
  ],
};
const targets = [
  { container: db, fromTag: db.tag, toTag: dbTo, updateKind: "major" as const },
  { container: cache, fromTag: cache.tag, toTag: cacheTo, updateKind: "patch" as const },
];
const ctx: PlanContext = { container: db, stack, fromTag: db.tag, toTag: dbTo, updateKind: "major", evidence: [], targets };
const g = guardPlan(draft, ctx);
console.log("guard:", g.issues.map((i) => `${i.level}: ${i.message}`).join(" | ") || "clean");
const sig = (f: (t: (typeof targets)[number]) => string) => targets.map((t) => `${t.container.service}:${f(t)}`).join(",");
const planId = createPlan({ hostId, containerName: "pp-feat", project: "pp-feat", fromTag: sig((t) => t.fromTag), toTag: sig((t) => t.toTag), scope: "stack",
  context: { ...ctx, evidence: undefined }, targets: targets.map((t) => ({ containerName: t.container.name, service: t.container.service, repository: t.container.repository, fromTag: t.fromTag, toTag: t.toTag, kind: t.updateKind })) });
updatePlan(planId, { plan: g.plan, issues: g.issues, status: g.blocked ? "blocked" : "ready", model: "e2e" });
ok(!g.blocked, "stack plan passes the safety checks");

const run = approveAndRun(planId, { acknowledgeManual: true });
let r = getRun(run.id)!;
for (let i = 0; i < 400 && !["paused", "succeeded", "failed", "rolled_back"].includes(r.status); i++) {
  await new Promise((res) => setTimeout(res, 1500));
  r = getRun(run.id)!;
}
const logs = getRunLogs(run.id).map((l) => l.line);
ok(logs.some((l) => /Counted the rows of \d+ table/.test(l)), "rows counted before the dump");
ok(logs.some((l) => /Data check passed: all \d+ tables and [\d,]+ rows are back/.test(l)), `data check after restore: ${logs.find((l) => /Data check/.test(l)) ?? "missing"}`);
ok(r.status === "paused", `run paused at the failing cache step (status ${r.status})`);
ok(Boolean(r.failure?.restorePoint && !r.failure.restorePoint.blocker), `restore point offered after "${r.failure?.restorePoint?.label}" keeping ${r.failure?.restorePoint?.kept.join(", ")}`);

decide(run.id, "keep");
const done = await waitForRun(run.id);
ok(done.status === "partial", `run ended as partly upgraded (status ${done.status}): ${done.error}`);
ok(imageOf("db") === `postgres:${dbTo}`, `db kept on Postgres 17 (now ${imageOf("db")})`);
ok(imageOf("cache") === "redis:7.2.4-alpine", `cache back on 7.2.4 (now ${imageOf("cache")})`);
ok(rows() === before, `all ${before} rows still in Postgres 17 (now ${rows()})`);
console.log(process.exitCode ? "\nSOME CHECKS FAILED" : "\nALL CHECKS PASSED");
process.exit(process.exitCode ?? 0);
