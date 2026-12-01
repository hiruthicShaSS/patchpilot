import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { appendRunLog, createRun, getPlan, getRun, getRunLogs, getRunState, maxRunLogSeq, updatePlan, updateRun } from "./db.js";
import type { PlanRecord, RunEvent, RunFailure, RunLogLine, RunRecord, StepStatus } from "./shared/types.js";
import { Executor, StepFailure, emptyState, type RunState } from "./exec/executor.js";
import { diagnose, validateFix } from "./exec/diagnose.js";
import { getAnswers, resolvePlanContainers } from "./plan/planner.js";
import { getApiKey, getHostById, getSettings } from "./settings.js";
import type { Host } from "./host/host.js";
import { config } from "./config.js";
import { notify } from "./notify.js";
import { scan } from "./scanner.js";
import { learn } from "./memory.js";
import { aiProfile } from "./llm/budget.js";
import { log, redact } from "./log.js";

export const runEvents = new EventEmitter();
runEvents.setMaxListeners(200);
/** One active run per host. */
const activeRuns = new Map<number, number>();

export function activeRunId(hostId: number) {
  return activeRuns.get(hostId) ?? null;
}

let selfImage: string | null | undefined;
/** Image used for tar/wget helper containers: the agent's or PatchPilot's own image, else alpine. */
async function helperImage(host: Host): Promise<string> {
  if (host.helperImage) return host.helperImage;
  if (config.helperImage) return config.helperImage;
  if (host.label === "local" && fs.existsSync("/.dockerenv")) {
    if (selfImage === undefined) {
      const r = await host.run(["docker", "inspect", "--format", "{{.Config.Image}}", os.hostname()]);
      selfImage = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
    }
    if (selfImage) return selfImage;
  }
  return "alpine:3.21";
}

function emit(runId: number, ev: RunEvent) {
  runEvents.emit(`run:${runId}`, ev);
}

type Logger = (l: Omit<RunLogLine, "seq" | "ts">) => void;
/** One logger (and one line counter) per run, shared by the executor and decisions. */
const loggers = new Map<number, Logger>();
function makeLogger(runId: number): Logger {
  const existing = loggers.get(runId);
  if (existing) return existing;
  let seq = maxRunLogSeq(runId);
  const logger: Logger = (l) => {
    const line: RunLogLine = { ...l, line: redact(l.line).slice(0, 4000), seq: ++seq, ts: new Date().toISOString() };
    try {
      appendRunLog(runId, line);
    } catch (e) {
      log.warn(`Could not store a log line for run ${runId}`, e);
    }
    emit(runId, { type: "log", line });
  };
  loggers.set(runId, logger);
  return logger;
}

export interface ApproveOptions {
  acknowledgeExec?: boolean;
  acknowledgeManual?: boolean;
}

async function makeExecutor(runId: number, planId: number, hostId: number, state?: RunState, setStep: (id: string, s: StepStatus) => void = () => {}) {
  const rec = getPlan(planId)!;
  const { rec: hostRec, host } = getHostById(hostId);
  const settings = getSettings(hostRec.accountId);
  const found = resolvePlanContainers(rec);
  if (!found) throw new Error("A container in this plan is not in the latest scan; rescan first.");
  const ex = new Executor({
    host, runId, plan: rec.plan!, container: found.container, stack: found.stack, targets: found.targets, answers: getAnswers(planId),
    backupDir: host.backupDir ?? settings.backupDir, helperImage: await helperImage(host), composeCommand: settings.composeCommand,
    log: makeLogger(runId), setStep, saveState: (s) => updateRun(runId, { state: s }), state,
  });
  return { ex, accountId: hostRec.accountId, found, rec };
}

/** Resolves when a run has finished (succeeded, failed, rolled back or partly upgraded). */
export async function waitForRun(runId: number, timeoutMs = 6 * 3600_000): Promise<RunRecord> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = getRun(runId)!;
    if (["succeeded", "failed", "rolled_back", "partial"].includes(r.status)) return r;
    if (Date.now() > until) throw new Error(`Run #${runId} did not finish in time`);
    await new Promise((res) => setTimeout(res, 3000));
  }
}

/** Runs started by automatic updates: nobody is watching, so a failure rolls back at once. */
const autoRuns = new Set<number>();

export function approveAndRun(planId: number, opts: ApproveOptions, how: { auto?: boolean } = {}): RunRecord {
  const rec = getPlan(planId);
  if (!rec?.plan) throw new Error("Plan not found");
  const hostId = rec.hostId;
  const active = activeRuns.get(hostId);
  if (active !== undefined) throw new Error(`Run #${active} is still in progress on this host; one upgrade at a time.`);
  if (rec.status !== "ready") throw new Error(`Plan is ${rec.status}; only ready plans can run.`);
  const plan = rec.plan;
  if (plan.steps.some((s) => s.type === "exec") && !opts.acknowledgeExec) throw new Error("This plan runs commands inside containers; confirm you reviewed them.");
  if (plan.risk === "manual_steps" && !opts.acknowledgeManual) throw new Error("This plan has manual-risk steps; confirm you reviewed them.");
  const found = resolvePlanContainers(rec);
  if (!found) throw new Error("A container in this plan no longer exists; rescan first.");
  const expected = rec.scope === "stack" ? (rec.targets ?? []).map((t) => [t.containerName, t.fromTag] as const) : [[rec.containerName, rec.fromTag] as const];
  for (const [name, from] of expected) {
    const now = found.targets.find((c) => c.name === name)?.tag;
    if (now !== from) throw new Error(`${name} now runs ${now}, not ${from}; refresh the plan.`);
  }
  getHostById(hostId); // throws if the host (agent) is offline

  const stepStatus: Record<string, StepStatus> = Object.fromEntries(plan.steps.map((s) => [s.id, "pending" as StepStatus]));
  const runId = createRun(hostId, planId, rec.containerName, plan.steps, stepStatus);
  updatePlan(planId, { status: "approved" });
  activeRuns.set(hostId, runId);
  if (how.auto) autoRuns.add(runId);
  void execute(runId, planId, hostId, stepStatus);
  return getRun(runId)!;
}

function runSummary(runId: number): string {
  return getRunLogs(runId).filter((l) => l.stream !== "stdout").slice(-60).map((l) => `[${l.stepId ?? ""}] ${l.line}`).join("\n");
}

interface Live {
  ex: Executor;
  accountId: number;
  found: NonNullable<ReturnType<typeof resolvePlanContainers>>;
  rec: PlanRecord;
  stepStatus: Record<string, StepStatus>;
  setStep: (id: string, s: StepStatus) => void;
  failure?: RunFailure;
  timer?: NodeJS.Timeout;
}
/** Runs that are executing or paused, kept in memory so a paused run can resume where it stopped. */
const live = new Map<number, Live>();

function describe(rec: PlanRecord) {
  return rec.scope === "stack"
    ? `stack ${rec.containerName}: ${(rec.targets ?? []).map((t) => `${t.service ?? t.containerName} ${t.fromTag} → ${t.toTag}`).join(", ")}`
    : `${rec.containerName} ${rec.fromTag} → ${rec.toTag}`;
}

function saveFailure(runId: number, l: Live, failure: RunFailure | undefined) {
  l.failure = failure;
  updateRun(runId, { state: { ...l.ex.state, failure } });
  if (failure) emit(runId, { type: "failure", failure });
}

async function execute(runId: number, planId: number, hostId: number, stepStatus: Record<string, StepStatus>) {
  const setStep = (id: string, status: StepStatus) => {
    stepStatus[id] = status;
    updateRun(runId, { stepStatus });
    emit(runId, { type: "step", stepId: id, status });
  };
  try {
    const ctx = await makeExecutor(runId, planId, hostId, undefined, setStep);
    live.set(runId, { ...ctx, stepStatus, setStep });
  } catch (e) {
    updateRun(runId, { status: "failed", error: (e as Error).message, finished: true });
    emit(runId, { type: "run", status: "failed", error: (e as Error).message });
    activeRuns.delete(hostId);
    return;
  }
  await proceed(runId, hostId, 0);
}

/** Run (or resume) from step `from`; on failure either pause for a decision or roll back. */
async function proceed(runId: number, hostId: number, from: number) {
  const l = live.get(runId)!;
  const { ex, accountId, found, rec } = l;
  try {
    await ex.run(from);
    saveFailure(runId, l, undefined);
    updateRun(runId, { status: "succeeded", finished: true, state: ex.state });
    emit(runId, { type: "run", status: "succeeded" });
    void notify(accountId, rec.scope === "stack" ? `✅ ${rec.containerName}: ${(rec.targets ?? []).length} services upgraded` : `✅ ${rec.containerName} upgraded to ${rec.toTag}`, `PatchPilot run #${runId} succeeded.`);
    void learn(accountId, found.container, `Run #${runId} SUCCEEDED: ${describe(rec)}.\nSteps: ${ex.steps.map((s) => `${s.type}: ${s.title}`).join("; ")}`, { planId: rec.id, runId, success: true });
    finish(runId, hostId);
  } catch (e) {
    const failure = e instanceof StepFailure ? e : new StepFailure(from, "unknown", e as Error);
    log.error(`Run ${runId} failed at ${failure.stepId}`, failure.cause);
    const settings = getSettings(accountId);
    if (!ex.state.rollbackAvailable) {
      // Nothing was changed yet (e.g. a backup failed): just stop.
      for (const [id, st] of Object.entries(l.stepStatus)) if (st === "pending") l.stepStatus[id] = "skipped";
      updateRun(runId, { status: "failed", error: failure.message, stepStatus: l.stepStatus, finished: true, state: ex.state });
      emit(runId, { type: "run", status: "failed", error: failure.message });
      void notify(accountId, `❌ ${rec.containerName} upgrade failed`, `Run #${runId}: ${failure.message}. Nothing was changed.`);
      finish(runId, hostId);
      return;
    }
    if (settings.onFailure === "rollback" || autoRuns.has(runId)) return void doRollback(runId, hostId, failure.message);
    await pause(runId, hostId, failure, settings.failureTimeoutMinutes);
  }
}

/** Stop at the failed step, diagnose it, and wait for the user (rolls back on its own after a timeout). */
async function pause(runId: number, hostId: number, f: StepFailure, timeoutMin: number) {
  const l = live.get(runId)!;
  const { ex, accountId, found, rec } = l;
  const step = f.index < ex.steps.length ? ex.steps[f.index]! : null;
  const attempts = (l.failure?.stepId === f.stepId ? l.failure.attempts : 0) + 1;
  const deadline = timeoutMin > 0 ? new Date(Date.now() + timeoutMin * 60_000).toISOString() : undefined;
  const cp = ex.restorePoint;
  const failure: RunFailure = {
    stepId: f.stepId, index: f.index, error: f.message, at: new Date().toISOString(), deadline,
    canSkip: !step || step.type === "verify_http" || step.type === "wait_healthy", attempts,
    restorePoint: cp ? { label: cp.label, stepId: cp.stepId, kept: cp.recreated, blocker: ex.restorePointBlocker() ?? undefined } : undefined,
  };
  updateRun(runId, { status: "paused", error: f.message });
  saveFailure(runId, l, failure);
  emit(runId, { type: "run", status: "paused", error: f.message });
  void notify(accountId, `⏸ ${rec.containerName} upgrade paused`, `Run #${runId} stopped at "${step?.title ?? "final health check"}": ${f.message}\nPatchPilot is diagnosing it. Open the run to fix, retry, skip or roll back${deadline ? ` (automatic rollback in ${timeoutMin} min)` : ""}.`);
  if (deadline) {
    l.timer = setTimeout(() => {
      if (live.get(runId)?.failure) void doRollback(runId, hostId, `No decision within ${timeoutMin} minutes after: ${f.message}`);
    }, timeoutMin * 60_000);
  }

  // Diagnose in the background; the UI shows it as soon as it's ready.
  const target = (step && found.stack.find((c) => c.name === step.container || c.service === step.service)) || found.container;
  const profile = aiProfile(getSettings(accountId));
  const host = getHostById(hostId).host;
  const diag = await diagnose({
    host, helperImage: await helperImage(host), plan: ex.plan, step, error: f.message, target, stack: found.stack,
    targets: rec.targets, key: getApiKey(accountId)?.key, ...profile.diagnosis, always: profile.diagnoseAlways,
    meter: { accountId, planId: rec.id, runId, purpose: "diagnosis" },
  });
  const v = validateFix(diag.fix, found.stack, `fix${attempts}_`);
  if (live.get(runId)?.failure !== failure) return; // decided while we were diagnosing
  saveFailure(runId, l, { ...failure, diagnosis: diag, fixSteps: v.steps.length ? v.steps : undefined, fixProblems: v.problems.length ? v.problems : undefined });
}

export type Decision = "fix" | "retry" | "skip" | "rollback" | "keep";

/** Apply the user's decision for a paused run. */
export function decide(runId: number, action: Decision, opts: { acknowledgeExec?: boolean } = {}): RunRecord {
  const l = live.get(runId);
  const run = getRun(runId);
  if (!l || !run || run.status !== "paused" || !l.failure) throw new Error("This run is not waiting for a decision.");
  const f = l.failure;
  const logLine = makeLogger(runId);
  if (action === "rollback") {
    clearTimeout(l.timer);
    void doRollback(runId, run.hostId, `You chose to roll back after: ${f.error}`);
    return getRun(runId)!;
  }
  if (action === "keep") {
    if (!f.restorePoint || f.restorePoint.blocker) throw new Error(f.restorePoint?.blocker ? `Can't keep the finished part: ${f.restorePoint.blocker}.` : "There is no restore point to go back to.");
    clearTimeout(l.timer);
    void doPartialRollback(runId, run.hostId, `You chose to keep what worked after: ${f.error}`);
    return getRun(runId)!;
  }
  let from = f.index;
  if (action === "skip") {
    if (!f.canSkip) throw new Error("Only checks can be skipped.");
    if (f.stepId !== "health") l.setStep(f.stepId, "skipped");
    logLine({ stream: "info", line: `⏭ You skipped "${f.stepId === "health" ? "final health check" : l.ex.steps[f.index]?.title}" and continued.`, stepId: f.stepId });
    from = f.index + 1;
    if (f.stepId === "health") {
      // Skipping the final check finishes the run.
      clearTimeout(l.timer);
      saveFailure(runId, l, undefined);
      updateRun(runId, { status: "succeeded", finished: true, error: null });
      emit(runId, { type: "run", status: "succeeded" });
      finish(runId, run.hostId);
      return getRun(runId)!;
    }
  } else if (action === "fix") {
    const steps = f.fixSteps;
    if (!steps?.length) throw new Error("There is no validated fix to apply. Retry, skip or roll back instead.");
    if (steps.some((s) => s.type === "exec") && !opts.acknowledgeExec) throw new Error("The fix runs a command inside a container; confirm you reviewed it.");
    const replace = f.diagnosis?.fix?.replaceStep ? 1 : 0;
    const plan = l.ex.plan;
    if (f.index < plan.steps.length) {
      // The fix's last step replaces the failed one when the diagnosis said "replace"; others go before it.
      if (replace) l.setStep(f.stepId, "skipped");
      plan.steps.splice(f.index + replace, 0, ...steps);
      from = f.index + replace;
    } else {
      plan.steps.push(...steps);
      from = plan.steps.length - steps.length;
    }
    for (const s of steps) l.stepStatus[s.id] = "pending";
    updateRun(runId, { steps: plan.steps, stepStatus: l.stepStatus });
    logLine({ stream: "info", line: `🛠 Applying fix: ${f.diagnosis?.fix?.explanation ?? ""}`, stepId: f.stepId });
    void learn(l.accountId, l.found.container, `Run #${runId} (${describe(l.rec)}) failed at "${f.stepId}": ${f.error}. Diagnosis: ${f.diagnosis?.summary}. The user applied this fix: ${f.diagnosis?.fix?.explanation} (${steps.map((s) => `${s.type} ${s.url ?? ""} timeout=${s.timeoutSec ?? ""}`).join("; ")}).`, { planId: l.rec.id, runId });
  } else {
    logLine({ stream: "info", line: `↻ Retrying "${l.ex.steps[f.index]?.title ?? "final health check"}".`, stepId: f.stepId });
  }
  clearTimeout(l.timer);
  saveFailure(runId, l, undefined);
  updateRun(runId, { status: "running", error: null });
  emit(runId, { type: "run", status: "running" });
  void proceed(runId, run.hostId, from);
  return getRun(runId)!;
}

async function doRollback(runId: number, hostId: number, reason: string) {
  const l = live.get(runId);
  if (!l) return;
  clearTimeout(l.timer);
  saveFailure(runId, l, undefined);
  const { ex, accountId, rec, found } = l;
  updateRun(runId, { status: "rolling_back", error: reason });
  emit(runId, { type: "run", status: "rolling_back", error: reason });
  try {
    await ex.rollback(reason);
    for (const [id, st] of Object.entries(l.stepStatus)) {
      if (st === "ok") l.stepStatus[id] = "rolled_back";
      else if (st === "pending") l.stepStatus[id] = "skipped";
    }
    updateRun(runId, { status: "rolled_back", stepStatus: l.stepStatus, finished: true, state: ex.state });
    emit(runId, { type: "run", status: "rolled_back", error: reason });
    void notify(accountId, `↩ ${rec.containerName} upgrade rolled back`, `Run #${runId}: ${reason}. PatchPilot restored the previous version.`);
  } catch (re) {
    const rmsg = `${reason}; ROLLBACK ALSO FAILED: ${(re as Error).message}`;
    makeLogger(runId)({ stream: "error", line: rmsg, stepId: "rollback" });
    updateRun(runId, { status: "failed", error: rmsg, finished: true, state: ex.state });
    emit(runId, { type: "run", status: "failed", error: rmsg });
    void notify(accountId, `❌ ${rec.containerName} rollback failed`, `Run #${runId}: ${rmsg}. Backups are in ${ex.state.backups[0]?.file.replace(/[^/\\]+$/, "") ?? "the backup directory"}.`);
  }
  void learn(accountId, found.container, `Run #${runId} (${describe(rec)}) was ROLLED BACK. Reason: ${reason}\nLog excerpt:\n${runSummary(runId)}`, { planId: rec.id, runId });
  finish(runId, hostId);
}

/** Go back to the last restore point: keep the services that were already upgraded, undo the rest. */
async function doPartialRollback(runId: number, hostId: number, reason: string) {
  const l = live.get(runId);
  if (!l) return;
  clearTimeout(l.timer);
  saveFailure(runId, l, undefined);
  const { ex, accountId, rec, found } = l;
  updateRun(runId, { status: "rolling_back", error: reason });
  emit(runId, { type: "run", status: "rolling_back", error: reason });
  try {
    const cp = await ex.rollbackToCheckpoint(reason);
    ex.steps.forEach((s, i) => {
      const st = l.stepStatus[s.id];
      if (i > cp.index && st === "ok") l.stepStatus[s.id] = "rolled_back";
      else if (st === "pending") l.stepStatus[s.id] = "skipped";
    });
    const msg = `Kept everything up to "${cp.label}"${cp.recreated.length ? ` (${cp.recreated.join(", ")} upgraded)` : ""}; undid the rest after: ${reason.replace(/^You chose to keep what worked after: /, "")}`;
    updateRun(runId, { status: "partial", error: msg, stepStatus: l.stepStatus, finished: true, state: ex.state });
    emit(runId, { type: "run", status: "partial", error: msg });
    void notify(accountId, `◐ ${rec.containerName} partly upgraded`, `Run #${runId}: ${msg}`);
    void learn(accountId, found.container, `Run #${runId} (${describe(rec)}) stopped part way and went back to its restore point after "${cp.label}". ${reason}\nLog excerpt:\n${runSummary(runId)}`, { planId: rec.id, runId });
  } catch (e) {
    // Going back to the restore point failed: fall back to undoing the whole run.
    makeLogger(runId)({ stream: "error", line: `Could not go back to the restore point: ${(e as Error).message}. Rolling back the whole run instead.`, stepId: "rollback" });
    live.set(runId, l);
    return void doRollback(runId, hostId, `${reason}; going back to the restore point failed: ${(e as Error).message}`);
  }
  finish(runId, hostId);
}

function finish(runId: number, hostId: number) {
  autoRuns.delete(runId);
  const l = live.get(runId);
  if (l) clearTimeout(l.timer);
  live.delete(runId);
  loggers.delete(runId);
  activeRuns.delete(hostId);
  // The containers just changed: rescan so the dashboard shows what is running now instead of the
  // pre-upgrade scan (which would still list the update that was just applied).
  makeLogger(runId)({ stream: "info", line: "Rescanning the host so the dashboard shows the new state.", stepId: "rescan" });
  loggers.delete(runId);
  scan(hostId).catch((e) => log.warn(`Rescan after run ${runId} failed`, e));
}

/** Manual rollback: of a paused run, or of a finished run (the "Roll back" button). */
export function rollbackRun(runId: number): RunRecord {
  const run = getRun(runId);
  if (!run) throw new Error("Run not found");
  if (run.status === "paused" && live.has(runId)) return decide(runId, "rollback");
  const active = activeRuns.get(run.hostId);
  if (active !== undefined) throw new Error(`Run #${active} is in progress on this host.`);
  const state = { ...emptyState(), ...getRunState(runId) } as RunState;
  if (!state.rollbackAvailable) throw new Error("Nothing to roll back for this run.");
  getHostById(run.hostId);
  activeRuns.set(run.hostId, runId);
  updateRun(runId, { status: "rolling_back" });
  emit(runId, { type: "run", status: "rolling_back" });
  void (async () => {
    try {
      const ctx = await makeExecutor(runId, run.planId, run.hostId, state);
      live.set(runId, { ...ctx, stepStatus: { ...run.stepStatus }, setStep: () => {} });
      await doRollback(runId, run.hostId, "requested by user");
    } catch (e) {
      makeLogger(runId)({ stream: "error", line: `Rollback failed: ${(e as Error).message}`, stepId: "rollback" });
      updateRun(runId, { status: "failed", error: `Rollback failed: ${(e as Error).message}` });
      emit(runId, { type: "run", status: "failed", error: (e as Error).message });
      activeRuns.delete(run.hostId);
    }
  })();
  return getRun(runId)!;
}
