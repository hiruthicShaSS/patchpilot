import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { config } from "./config.js";
import type {
  AccountInfo,
  HostInfo,
  MemoryEntry,
  EvidenceSource,
  GuardIssue,
  PlanRecord,
  RunLogLine,
  RunRecord,
  ScanResult,
  UpgradePlan,
} from "./shared/types.js";

export const db = new DatabaseSync(path.join(config.dataDir, "patchpilot.db"));
db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

const MIGRATIONS = [
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE scans (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
     host TEXT NOT NULL, result TEXT, error TEXT);
   CREATE TABLE research_cache (image TEXT NOT NULL, from_tag TEXT NOT NULL, to_tag TEXT NOT NULL,
     evidence TEXT NOT NULL, fetched_at TEXT NOT NULL, PRIMARY KEY (image, from_tag, to_tag));
   CREATE TABLE plans (id INTEGER PRIMARY KEY AUTOINCREMENT, container_name TEXT NOT NULL, project TEXT,
     service TEXT, from_tag TEXT NOT NULL, to_tag TEXT NOT NULL, status TEXT NOT NULL, plan TEXT,
     issues TEXT NOT NULL DEFAULT '[]', review TEXT, evidence TEXT NOT NULL DEFAULT '[]',
     answers TEXT, answer_preview TEXT NOT NULL DEFAULT '{}', model TEXT, error TEXT,
     context TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id INTEGER NOT NULL REFERENCES plans(id),
     container_name TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
     step_status TEXT NOT NULL, steps TEXT NOT NULL, state TEXT NOT NULL DEFAULT '{}', error TEXT);
   CREATE TABLE run_logs (run_id INTEGER NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL, ts TEXT NOT NULL,
     step_id TEXT, stream TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (run_id, seq));`,
  // v2: accounts, hosts (local / ssh / agent), per-host scans/plans/runs, learning memory.
  `CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT,
     password_hash TEXT, created_at TEXT NOT NULL);
   CREATE TABLE hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
     name TEXT NOT NULL, kind TEXT NOT NULL, ssh_target TEXT, token_hash TEXT UNIQUE, info TEXT NOT NULL DEFAULT '{}',
     last_seen TEXT, created_at TEXT NOT NULL);
   ALTER TABLE scans ADD COLUMN host_id INTEGER;
   ALTER TABLE plans ADD COLUMN host_id INTEGER;
   ALTER TABLE runs ADD COLUMN host_id INTEGER;
   CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
     scope TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE INDEX plans_host ON plans(host_id);
   CREATE INDEX runs_host ON runs(host_id);
   CREATE INDEX scans_host ON scans(host_id);`,
  // v3: stack-level plans (several services at once) and when a plan was generated (cache labels).
  `ALTER TABLE plans ADD COLUMN scope TEXT NOT NULL DEFAULT 'container';
   ALTER TABLE plans ADD COLUMN targets TEXT;
   ALTER TABLE plans ADD COLUMN planned_at TEXT;`,
  // v4: AI usage and cost per call, attributed to a plan and/or a run.
  `CREATE TABLE ai_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, plan_id INTEGER, run_id INTEGER,
     purpose TEXT NOT NULL, model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL,
     output_tokens INTEGER NOT NULL, thinking_tokens INTEGER NOT NULL, search_queries INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL, created_at TEXT NOT NULL);
   CREATE INDEX ai_usage_plan ON ai_usage(plan_id);
   CREATE INDEX ai_usage_run ON ai_usage(run_id);
   CREATE INDEX ai_usage_account ON ai_usage(account_id, created_at);`,
];

db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)");
// BEGIN IMMEDIATE takes the write lock first, so concurrent processes migrate one at a time.
db.exec("BEGIN IMMEDIATE");
try {
  const row = db.prepare("SELECT v FROM schema_version").get() as { v: number } | undefined;
  let v = row?.v ?? 0;
  if (!row) db.prepare("INSERT INTO schema_version (v) VALUES (0)").run();
  while (v < MIGRATIONS.length) db.exec(MIGRATIONS[v++]!);
  db.prepare("UPDATE schema_version SET v = ?").run(v);
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  throw e;
}

const now = () => new Date().toISOString();
const j = <T>(s: unknown, fallback: T): T => (typeof s === "string" && s ? (JSON.parse(s) as T) : fallback);

// ---------- settings ----------
export function getSetting(key: string): string | undefined {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value;
}
export function setSetting(key: string, value: string | null) {
  if (value === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

// ---------- scans ----------
export function createScan(hostId: number, label: string): number {
  return Number(db.prepare("INSERT INTO scans (started_at, host, host_id) VALUES (?, ?, ?)").run(now(), label, hostId).lastInsertRowid);
}
export function finishScan(id: number, hostId: number, result: ScanResult["containers"] | null, error?: string) {
  db.prepare("UPDATE scans SET finished_at = ?, result = ?, error = ? WHERE id = ?").run(
    now(), result ? JSON.stringify(result) : null, error ?? null, id);
  db.prepare("DELETE FROM scans WHERE host_id = ? AND id NOT IN (SELECT id FROM scans WHERE host_id = ? ORDER BY id DESC LIMIT 10)").run(hostId, hostId);
}
export function latestScan(hostId: number): ScanResult | null {
  const r = db.prepare("SELECT * FROM scans WHERE host_id = ? AND result IS NOT NULL ORDER BY id DESC LIMIT 1").get(hostId) as any;
  if (!r) return null;
  return { id: r.id, startedAt: r.started_at, finishedAt: r.finished_at, host: r.host, containers: j(r.result, []), error: r.error ?? undefined };
}

export function lastScanError(hostId: number): { at: string; error: string } | null {
  const r = db.prepare("SELECT finished_at, error, result FROM scans WHERE host_id = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(hostId) as any;
  return r && r.error ? { at: r.finished_at, error: r.error } : null;
}

// ---------- research cache ----------
export function getResearch(image: string, from: string, to: string, maxAgeHours = 24): EvidenceSource[] | null {
  const r = db.prepare("SELECT evidence, fetched_at FROM research_cache WHERE image = ? AND from_tag = ? AND to_tag = ?").get(image, from, to) as any;
  if (!r) return null;
  if (Date.now() - Date.parse(r.fetched_at) > maxAgeHours * 3600_000) return null;
  return j(r.evidence, []);
}
/** Small JSON cache (tag dates, advisories) in the research table; removed by housekeeping after 30 days. */
export function getCached<T>(cacheKey: string, maxAgeHours: number): T | null {
  const r = db.prepare("SELECT evidence, fetched_at FROM research_cache WHERE image = ? AND from_tag = '' AND to_tag = ''").get(cacheKey) as any;
  if (!r || Date.now() - Date.parse(r.fetched_at) > maxAgeHours * 3600_000) return null;
  return j(r.evidence, null);
}
export function putCached(cacheKey: string, value: unknown) {
  db.prepare(`INSERT INTO research_cache (image, from_tag, to_tag, evidence, fetched_at) VALUES (?, '', '', ?, ?)
    ON CONFLICT(image, from_tag, to_tag) DO UPDATE SET evidence = excluded.evidence, fetched_at = excluded.fetched_at`).run(cacheKey, JSON.stringify(value), now());
}

export function putResearch(image: string, from: string, to: string, ev: EvidenceSource[]) {
  db.prepare(`INSERT INTO research_cache (image, from_tag, to_tag, evidence, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(image, from_tag, to_tag) DO UPDATE SET evidence = excluded.evidence, fetched_at = excluded.fetched_at`)
    .run(image, from, to, JSON.stringify(ev), now());
}

// ---------- plans ----------
function rowToPlan(r: any): PlanRecord {
  return {
    id: r.id, hostId: r.host_id, scope: r.scope ?? "container", targets: j(r.targets, undefined), plannedAt: r.planned_at ?? undefined,
    containerName: r.container_name, project: r.project ?? undefined, service: r.service ?? undefined,
    fromTag: r.from_tag, toTag: r.to_tag, status: r.status, plan: j<UpgradePlan | undefined>(r.plan, undefined),
    issues: j<GuardIssue[]>(r.issues, []), review: j(r.review, undefined), evidence: j<EvidenceSource[]>(r.evidence, []),
    answered: Object.keys(j<Record<string, string>>(r.answer_preview, {})),
    answerPreview: j(r.answer_preview, {}), model: r.model ?? undefined, createdAt: r.created_at, updatedAt: r.updated_at,
    error: r.error ?? undefined,
  };
}
export function createPlan(p: { hostId: number; containerName: string; project?: string; service?: string; fromTag: string; toTag: string; context: unknown;
  scope?: "container" | "stack"; targets?: PlanRecord["targets"] }): number {
  return Number(db.prepare(`INSERT INTO plans (host_id, container_name, project, service, from_tag, to_tag, status, context, created_at, updated_at, scope, targets)
    VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`).run(p.hostId, p.containerName, p.project ?? null, p.service ?? null, p.fromTag, p.toTag,
    JSON.stringify(p.context), now(), now(), p.scope ?? "container", p.targets ? JSON.stringify(p.targets) : null).lastInsertRowid);
}
export function updatePlan(id: number, patch: Partial<{ status: PlanRecord["status"]; plan: UpgradePlan; issues: GuardIssue[];
  review: PlanRecord["review"]; evidence: EvidenceSource[]; answersEnc: string; answerPreview: Record<string, string>;
  model: string; error: string | null; planned: boolean }>) {
  const map: Record<string, [string, unknown]> = {
    status: ["status", patch.status], plan: ["plan", patch.plan && JSON.stringify(patch.plan)],
    issues: ["issues", patch.issues && JSON.stringify(patch.issues)], review: ["review", patch.review && JSON.stringify(patch.review)],
    evidence: ["evidence", patch.evidence && JSON.stringify(patch.evidence)], answersEnc: ["answers", patch.answersEnc],
    answerPreview: ["answer_preview", patch.answerPreview && JSON.stringify(patch.answerPreview)], model: ["model", patch.model],
    error: ["error", patch.error], planned: ["planned_at", patch.planned ? now() : undefined],
  };
  const sets: string[] = [];
  const vals: any[] = [];
  for (const k of Object.keys(patch)) {
    const m = map[k];
    if (!m) continue;
    sets.push(`${m[0]} = ?`);
    vals.push(m[1] ?? null);
  }
  sets.push("updated_at = ?");
  vals.push(now(), id);
  db.prepare(`UPDATE plans SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}
export function getPlan(id: number): PlanRecord | null {
  const r = db.prepare("SELECT * FROM plans WHERE id = ?").get(id) as any;
  if (!r) return null;
  return rowToPlan(r);
}
export function getPlanInternals(id: number): { answersEnc: string | null; context: any } | null {
  const r = db.prepare("SELECT answers, context FROM plans WHERE id = ?").get(id) as any;
  return r ? { answersEnc: r.answers ?? null, context: j(r.context, null) } : null;
}
export function listPlans(hostIds: number[], limit = 100): PlanRecord[] {
  if (!hostIds.length) return [];
  return (db.prepare(`SELECT * FROM plans WHERE host_id IN (${hostIds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT ?`).all(...hostIds, limit) as any[]).map(rowToPlan);
}
export function latestPlanFor(hostId: number, containerName: string, toTag: string): PlanRecord | null {
  const r = db.prepare("SELECT id FROM plans WHERE host_id = ? AND container_name = ? AND to_tag = ? AND status NOT IN ('rejected','error') ORDER BY id DESC LIMIT 1")
    .get(hostId, containerName, toTag) as any;
  return r ? getPlan(r.id) : null;
}

// ---------- runs ----------
function rowToRun(r: any): RunRecord {
  const state = j<any>(r.state, {});
  return {
    id: r.id, hostId: r.host_id, planId: r.plan_id, containerName: r.container_name, status: r.status, startedAt: r.started_at,
    finishedAt: r.finished_at ?? undefined, stepStatus: j(r.step_status, {}), steps: j(r.steps, []),
    error: r.error ?? undefined, rollbackAvailable: Boolean(state.rollbackAvailable), failure: state.failure ?? undefined,
  };
}
export function createRun(hostId: number, planId: number, containerName: string, steps: unknown[], stepStatus: Record<string, string>): number {
  return Number(db.prepare(`INSERT INTO runs (host_id, plan_id, container_name, status, started_at, step_status, steps)
    VALUES (?, ?, ?, 'running', ?, ?, ?)`).run(hostId, planId, containerName, now(), JSON.stringify(stepStatus), JSON.stringify(steps)).lastInsertRowid);
}
export function updateRun(id: number, patch: Partial<{ status: RunRecord["status"]; stepStatus: RunRecord["stepStatus"]; state: unknown; error: string | null; finished: boolean; steps: unknown[] }>) {
  const sets: string[] = [];
  const vals: any[] = [];
  if (patch.status) { sets.push("status = ?"); vals.push(patch.status); }
  if (patch.stepStatus) { sets.push("step_status = ?"); vals.push(JSON.stringify(patch.stepStatus)); }
  if (patch.steps) { sets.push("steps = ?"); vals.push(JSON.stringify(patch.steps)); }
  if (patch.state !== undefined) { sets.push("state = ?"); vals.push(JSON.stringify(patch.state)); }
  if (patch.error !== undefined) { sets.push("error = ?"); vals.push(patch.error); }
  if (patch.finished) { sets.push("finished_at = ?"); vals.push(now()); }
  if (!sets.length) return;
  vals.push(id);
  db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}
export function getRun(id: number): RunRecord | null {
  const r = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as any;
  return r ? rowToRun(r) : null;
}
export function getRunState(id: number): any {
  const r = db.prepare("SELECT state FROM runs WHERE id = ?").get(id) as any;
  return j(r?.state, {});
}
export function listRuns(hostIds: number[], limit = 100): RunRecord[] {
  if (!hostIds.length) return [];
  return (db.prepare(`SELECT * FROM runs WHERE host_id IN (${hostIds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT ?`).all(...hostIds, limit) as any[]).map(rowToRun);
}
export function markInterruptedRuns() {
  db.prepare("UPDATE runs SET status = 'failed', error = 'PatchPilot restarted while this run was in progress. Backups and the rollback state are kept: use Roll back if needed.', finished_at = ? WHERE status IN ('running','rolling_back','paused')").run(now());
}
export function appendRunLog(runId: number, l: RunLogLine) {
  db.prepare("INSERT OR IGNORE INTO run_logs (run_id, seq, ts, step_id, stream, line) VALUES (?, ?, ?, ?, ?, ?)").run(
    runId, l.seq, l.ts, l.stepId ?? null, l.stream, l.line);
}
export function getRunLogs(runId: number, afterSeq = -1): RunLogLine[] {
  return (db.prepare("SELECT * FROM run_logs WHERE run_id = ? AND seq > ? ORDER BY seq").all(runId, afterSeq) as any[]).map((r) => ({
    seq: r.seq, ts: r.ts, stepId: r.step_id ?? undefined, stream: r.stream, line: r.line,
  }));
}
export function maxRunLogSeq(runId: number): number {
  const r = db.prepare("SELECT MAX(seq) AS m FROM run_logs WHERE run_id = ?").get(runId) as any;
  return r?.m ?? -1;
}

// ---------- accounts ----------
function rowToAccount(r: any): AccountInfo {
  return { id: r.id, email: r.email, name: r.name ?? undefined, createdAt: r.created_at };
}
export function createAccount(email: string, passwordHash: string | null, name?: string): number {
  return Number(db.prepare("INSERT INTO accounts (email, name, password_hash, created_at) VALUES (?, ?, ?, ?)").run(email.toLowerCase(), name ?? null, passwordHash, now()).lastInsertRowid);
}
export function getAccount(id: number): AccountInfo | null {
  const r = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as any;
  return r ? rowToAccount(r) : null;
}
export function findAccountByEmail(email: string): (AccountInfo & { passwordHash: string | null }) | null {
  const r = db.prepare("SELECT * FROM accounts WHERE email = ?").get(email.toLowerCase()) as any;
  return r ? { ...rowToAccount(r), passwordHash: r.password_hash ?? null } : null;
}
export function countAccounts(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as any).n;
}

// ---------- hosts ----------
export type HostRecord = HostInfo & { accountId: number };
function rowToHost(r: any): HostRecord {
  return { id: r.id, accountId: r.account_id, name: r.name, kind: r.kind, sshTarget: r.ssh_target ?? undefined,
    info: j(r.info, {}), lastSeen: r.last_seen ?? undefined, createdAt: r.created_at };
}
export function createHost(accountId: number, h: { name: string; kind: HostInfo["kind"]; sshTarget?: string; tokenHash?: string }): number {
  return Number(db.prepare("INSERT INTO hosts (account_id, name, kind, ssh_target, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(accountId, h.name, h.kind, h.sshTarget ?? null, h.tokenHash ?? null, now()).lastInsertRowid);
}
export function listHosts(accountId?: number): HostRecord[] {
  const rows = accountId === undefined ? db.prepare("SELECT * FROM hosts ORDER BY id").all() : db.prepare("SELECT * FROM hosts WHERE account_id = ? ORDER BY id").all(accountId);
  return (rows as any[]).map(rowToHost);
}
export function getHostRecord(id: number): HostRecord | null {
  const r = db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as any;
  return r ? rowToHost(r) : null;
}
export function findHostByToken(tokenHash: string): HostRecord | null {
  const r = db.prepare("SELECT * FROM hosts WHERE token_hash = ?").get(tokenHash) as any;
  return r ? rowToHost(r) : null;
}
export function updateHost(id: number, patch: { name?: string; info?: unknown; lastSeen?: boolean; tokenHash?: string; sshTarget?: string }) {
  if (patch.name !== undefined) db.prepare("UPDATE hosts SET name = ? WHERE id = ?").run(patch.name, id);
  if (patch.info !== undefined) db.prepare("UPDATE hosts SET info = ? WHERE id = ?").run(JSON.stringify(patch.info), id);
  if (patch.lastSeen) db.prepare("UPDATE hosts SET last_seen = ? WHERE id = ?").run(now(), id);
  if (patch.tokenHash !== undefined) db.prepare("UPDATE hosts SET token_hash = ? WHERE id = ?").run(patch.tokenHash, id);
  if (patch.sshTarget !== undefined) db.prepare("UPDATE hosts SET ssh_target = ? WHERE id = ?").run(patch.sshTarget, id);
}
export function deleteHost(id: number) {
  // History is kept (plans/runs keep their host_id); only the host record and its scans go.
  db.prepare("DELETE FROM scans WHERE host_id = ?").run(id);
  db.prepare("DELETE FROM hosts WHERE id = ?").run(id);
}

// ---------- memory ----------
function rowToMemory(r: any): MemoryEntry {
  return { id: r.id, scope: r.scope, text: r.text, source: r.source, createdAt: r.created_at };
}
export function addMemory(accountId: number, m: { scope: string; text: string; source: MemoryEntry["source"] }): number {
  return Number(db.prepare("INSERT INTO memories (account_id, scope, text, source, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(accountId, m.scope.slice(0, 200), m.text.slice(0, 1000), m.source, now()).lastInsertRowid);
}
export function listMemories(accountId: number): MemoryEntry[] {
  return (db.prepare("SELECT * FROM memories WHERE account_id = ? ORDER BY id DESC LIMIT 500").all(accountId) as any[]).map(rowToMemory);
}
export function updateMemory(accountId: number, id: number, text: string, scope?: string) {
  db.prepare("UPDATE memories SET text = ?, scope = COALESCE(?, scope) WHERE id = ? AND account_id = ?").run(text.slice(0, 1000), scope ?? null, id, accountId);
}
export function deleteMemory(accountId: number, id: number) {
  db.prepare("DELETE FROM memories WHERE id = ? AND account_id = ?").run(id, accountId);
}

/**
 * Self-hosted bootstrap: one implicit account owning the local Docker host. Also adopts data
 * written before multi-host support (rows without host_id, global settings keys).
 */
export function ensureSelfHostedAccount(): { accountId: number; hostId: number } {
  const acc = db.prepare("SELECT id FROM accounts ORDER BY id LIMIT 1").get() as any;
  const accountId: number = acc ? acc.id : createAccount("admin@localhost", null, "Admin");
  const host = db.prepare("SELECT id FROM hosts WHERE account_id = ? AND kind = 'local' ORDER BY id LIMIT 1").get(accountId) as any;
  const hostId: number = host ? host.id : createHost(accountId, { name: "This server", kind: "local" });
  for (const t of ["scans", "plans", "runs"]) db.prepare(`UPDATE ${t} SET host_id = ? WHERE host_id IS NULL`).run(hostId);
  for (const k of ["settings", "gemini_key_enc", "gemini_key_hint", "smtp_url_enc"]) {
    const v = getSetting(k);
    if (v === undefined) continue;
    if (getSetting(`a${accountId}:${k}`) === undefined) setSetting(`a${accountId}:${k}`, v);
    setSetting(k, null);
  }
  return { accountId, hostId };
}

/** Self-hosted: the implicit account is "unclaimed" until someone sets its email and password in the UI. */
export function accountClaimed(id: number): boolean {
  const r = db.prepare("SELECT password_hash FROM accounts WHERE id = ?").get(id) as any;
  return Boolean(r?.password_hash);
}
export function claimAccount(id: number, email: string, passwordHash: string, name?: string) {
  db.prepare("UPDATE accounts SET email = ?, password_hash = ?, name = COALESCE(?, name) WHERE id = ?").run(email.toLowerCase(), passwordHash, name ?? null, id);
}

// ---------- AI usage ----------
export interface UsageRow {
  accountId: number;
  planId?: number;
  runId?: number;
  purpose: string;
  model: string;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  searchQueries: number;
  costUsd: number | null;
}
export function recordUsage(u: UsageRow) {
  db.prepare(`INSERT INTO ai_usage (account_id, plan_id, run_id, purpose, model, prompt_tokens, cached_tokens, output_tokens, thinking_tokens, search_queries, cost_usd, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(u.accountId, u.planId ?? null, u.runId ?? null, u.purpose, u.model, u.promptTokens, u.cachedTokens,
    u.outputTokens, u.thinkingTokens, u.searchQueries, u.costUsd, now());
}
export interface UsageSummary {
  calls: number;
  tokens: number;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  searchQueries: number;
  costUsd: number;
  /** Some calls used a model without a known price. */
  unpriced: number;
  byPurpose: Array<{ purpose: string; calls: number; tokens: number; costUsd: number }>;
}
function summarize(where: string, args: unknown[]): UsageSummary {
  const rows = db.prepare(`SELECT purpose, COUNT(*) calls, SUM(prompt_tokens) p, SUM(cached_tokens) c, SUM(output_tokens) o, SUM(thinking_tokens) t,
    SUM(search_queries) q, SUM(COALESCE(cost_usd, 0)) usd, SUM(cost_usd IS NULL) unpriced FROM ai_usage WHERE ${where} GROUP BY purpose`).all(...(args as any[])) as any[];
  const s: UsageSummary = { calls: 0, tokens: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0, searchQueries: 0, costUsd: 0, unpriced: 0, byPurpose: [] };
  for (const r of rows) {
    s.calls += r.calls; s.promptTokens += r.p; s.cachedTokens += r.c; s.outputTokens += r.o; s.thinkingTokens += r.t;
    s.searchQueries += r.q; s.costUsd += r.usd; s.unpriced += r.unpriced;
    s.byPurpose.push({ purpose: r.purpose, calls: r.calls, tokens: r.p + r.o + r.t, costUsd: r.usd });
  }
  s.tokens = s.promptTokens + s.outputTokens + s.thinkingTokens;
  s.byPurpose.sort((a, b) => b.costUsd - a.costUsd);
  return s;
}
export const planUsage = (planId: number) => summarize("plan_id = ? AND run_id IS NULL", [planId]);
export const runUsage = (runId: number) => summarize("run_id = ?", [runId]);
export const accountUsageSince = (accountId: number, sinceIso: string) => summarize("account_id = ? AND created_at >= ?", [accountId, sinceIso]);
export function runCosts(runIds: number[]): Record<number, number> {
  if (!runIds.length) return {};
  const rows = db.prepare(`SELECT run_id, SUM(COALESCE(cost_usd,0)) usd FROM ai_usage WHERE run_id IN (${runIds.map(() => "?").join(",")}) GROUP BY run_id`).all(...runIds) as any[];
  return Object.fromEntries(rows.map((r) => [r.run_id, r.usd]));
}
export function planCosts(planIds: number[]): Record<number, number> {
  if (!planIds.length) return {};
  const rows = db.prepare(`SELECT plan_id, SUM(COALESCE(cost_usd,0)) usd FROM ai_usage WHERE run_id IS NULL AND plan_id IN (${planIds.map(() => "?").join(",")}) GROUP BY plan_id`).all(...planIds) as any[];
  return Object.fromEntries(rows.map((r) => [r.plan_id, r.usd]));
}

/**
 * Keeps the database small on long-running installs: full run logs are kept for `logDays` (the run
 * records themselves, their status and steps, are kept forever), cached release-note research is
 * refetched after `researchDays`, and AI usage rows are summarised away after a year.
 */
export function housekeeping(logDays = 90, researchDays = 30) {
  const cutoff = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
  const logs = db.prepare("DELETE FROM run_logs WHERE run_id IN (SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ?)").run(cutoff(logDays));
  const research = db.prepare("DELETE FROM research_cache WHERE fetched_at < ?").run(cutoff(researchDays));
  db.prepare("DELETE FROM ai_usage WHERE created_at < ?").run(cutoff(400));
  if (Number(logs.changes) + Number(research.changes) > 1000) db.exec("VACUUM");
  return { logLines: Number(logs.changes), research: Number(research.changes) };
}
