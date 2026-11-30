import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import { appendRunLog, createRun, getPlan, getRun, getRunLogs, getRunState, maxRunLogSeq, updatePlan, updateRun } from "./db.js";
import type { RunEvent, RunLogLine, RunRecord, StepStatus } from "./shared/types.js";
import { Executor, emptyState, type RunState } from "./exec/executor.js";
import { getAnswers, resolvePlanContainers } from "./plan/planner.js";
import { getHostById, getSettings } from "./settings.js";
import type { Host } from "./host/host.js";
import { config } from "./config.js";
import { notify } from "./notify.js";
import { learn } from "./memory.js";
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

function makeLogger(runId: number) {
  let seq = maxRunLogSeq(runId);
  return (l: Omit<RunLogLine, "seq" | "ts">) => {
    const line: RunLogLine = { ...l, line: redact(l.line).slice(0, 4000), seq: ++seq, ts: new Date().toISOString() };
    appendRunLog(runId, line);
    emit(runId, { type: "log", line });
  };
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

export function approveAndRun(planId: number, opts: ApproveOptions): RunRecord {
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
  void execute(runId, planId, hostId, stepStatus);
  return getRun(runId)!;
}

function runSummary(runId: number): string {
  return getRunLogs(runId).filter((l) => l.stream !== "stdout").slice(-60).map((l) => `[${l.stepId ?? ""}] ${l.line}`).join("\n");
}

async function execute(runId: number, planId: number, hostId: number, stepStatus: Record<string, StepStatus>) {
  const setStep = (id: string, status: StepStatus) => {
    stepStatus[id] = status;
    updateRun(runId, { stepStatus });
    emit(runId, { type: "step", stepId: id, status });
  };
  let ctx: Awaited<ReturnType<typeof makeExecutor>> | null = null;
  try {
    ctx = await makeExecutor(runId, planId, hostId, undefined, setStep);
  } catch (e) {
    updateRun(runId, { status: "failed", error: (e as Error).message, finished: true });
    emit(runId, { type: "run", status: "failed", error: (e as Error).message });
    activeRuns.delete(hostId);
    return;
  }
  const { ex, accountId, found, rec } = ctx;
  const logLine = makeLogger(runId);
  const what = rec.scope === "stack" ? `stack ${rec.containerName}: ${(rec.targets ?? []).map((t) => `${t.service ?? t.containerName} ${t.fromTag} → ${t.toTag}`).join(", ")}` : `${rec.containerName} ${rec.fromTag} → ${rec.toTag}`;
  try {
    await ex.run();
    updateRun(runId, { status: "succeeded", finished: true, state: ex.state });
    emit(runId, { type: "run", status: "succeeded" });
    void notify(accountId, rec.scope === "stack" ? `✅ ${rec.containerName}: ${(rec.targets ?? []).length} services upgraded` : `✅ ${rec.containerName} upgraded to ${rec.toTag}`, `PatchPilot run #${runId} succeeded.`);
    void learn(accountId, found.container, `Run #${runId} SUCCEEDED: ${what}.\nSteps: ${rec.plan!.steps.map((s) => `${s.type}: ${s.title}`).join("; ")}`);
  } catch (e) {
    const msg = (e as Error).message;
    log.error(`Run ${runId} failed`, e);
    if (ex.state.rollbackAvailable) {
      updateRun(runId, { status: "rolling_back", error: msg });
      emit(runId, { type: "run", status: "rolling_back", error: msg });
      try {
        await ex.rollback(msg);
        for (const [id, st] of Object.entries(stepStatus)) {
          if (st === "ok") stepStatus[id] = "rolled_back";
          else if (st === "pending") stepStatus[id] = "skipped";
        }
        updateRun(runId, { status: "rolled_back", stepStatus, finished: true, state: ex.state });
        emit(runId, { type: "run", status: "rolled_back", error: msg });
        void notify(accountId, `↩ ${rec.containerName} upgrade rolled back`, `Run #${runId} failed (${msg}) and PatchPilot restored the previous version.`);
      } catch (re) {
        const rmsg = `${msg}; ROLLBACK ALSO FAILED: ${(re as Error).message}`;
        logLine({ stream: "error", line: rmsg, stepId: "rollback" });
        updateRun(runId, { status: "failed", error: rmsg, finished: true, state: ex.state });
        emit(runId, { type: "run", status: "failed", error: rmsg });
        void notify(accountId, `❌ ${rec.containerName} upgrade failed and rollback failed`, `Run #${runId}: ${rmsg}. Backups are in ${ex.state.backups[0]?.file.replace(/[^/\\]+$/, "") ?? "the backup directory"}.`);
      }
    } else {
      for (const [id, st] of Object.entries(stepStatus)) if (st === "pending") stepStatus[id] = "skipped";
      updateRun(runId, { status: "failed", error: msg, stepStatus, finished: true, state: ex.state });
      emit(runId, { type: "run", status: "failed", error: msg });
      void notify(accountId, `❌ ${rec.containerName} upgrade failed`, `Run #${runId}: ${msg}. Nothing was changed.`);
    }
    void learn(accountId, found.container, `Run #${runId} FAILED: ${what}.\nError: ${msg}\nLog excerpt:\n${runSummary(runId)}`);
  } finally {
    activeRuns.delete(hostId);
  }
}

/** Manual rollback of a finished run (the "Roll back" button). */
export function rollbackRun(runId: number): RunRecord {
  const run = getRun(runId);
  if (!run) throw new Error("Run not found");
  const active = activeRuns.get(run.hostId);
  if (active !== undefined) throw new Error(`Run #${active} is in progress on this host.`);
  const state = { ...emptyState(), ...getRunState(runId) } as RunState;
  if (!state.rollbackAvailable) throw new Error("Nothing to roll back for this run.");
  getHostById(run.hostId);
  activeRuns.set(run.hostId, runId);
  updateRun(runId, { status: "rolling_back" });
  emit(runId, { type: "run", status: "rolling_back" });
  void (async () => {
    const logLine = makeLogger(runId);
    try {
      const { ex, accountId, found, rec } = await makeExecutor(runId, run.planId, run.hostId, state);
      await ex.rollback("requested by user");
      const stepStatus = Object.fromEntries(Object.entries(run.stepStatus).map(([k, v]) => [k, v === "ok" ? "rolled_back" : v])) as Record<string, StepStatus>;
      updateRun(runId, { status: "rolled_back", stepStatus, state: ex.state });
      emit(runId, { type: "run", status: "rolled_back" });
      void learn(accountId, found.container, `The user manually ROLLED BACK run #${runId} (${rec.containerName} ${rec.fromTag} → ${rec.toTag}) after it had succeeded. Something about the new version was not acceptable to them.`);
    } catch (e) {
      logLine({ stream: "error", line: `Rollback failed: ${(e as Error).message}`, stepId: "rollback" });
      updateRun(runId, { status: "failed", error: `Rollback failed: ${(e as Error).message}` });
      emit(runId, { type: "run", status: "failed", error: (e as Error).message });
    } finally {
      activeRuns.delete(run.hostId);
    }
  })();
  return getRun(runId)!;
}
