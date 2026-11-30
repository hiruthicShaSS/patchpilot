import { EventEmitter } from "node:events";
import fs from "node:fs";
import { appendRunLog, createRun, getPlan, getRun, getRunState, maxRunLogSeq, updatePlan, updateRun } from "./db.js";
import type { RunEvent, RunLogLine, RunRecord, StepStatus } from "./shared/types.js";
import { Executor, emptyState, type RunState } from "./exec/executor.js";
import { findContainer, getAnswers } from "./plan/planner.js";
import { getHost, getSettings } from "./settings.js";
import { config } from "./config.js";
import { notify } from "./notify.js";
import { log, redact } from "./log.js";

export const runEvents = new EventEmitter();
runEvents.setMaxListeners(100);
let activeRun: number | null = null;

export function activeRunId() {
  return activeRun;
}

let helperImageCache: string | null = null;
/** Image used for tar/wget helper containers: PatchPilot's own image when containerised, else alpine. */
async function helperImage(): Promise<string> {
  if (config.helperImage) return config.helperImage;
  if (helperImageCache) return helperImageCache;
  const host = getHost();
  let img = "alpine:3.21";
  if (host.label === "local" && fs.existsSync("/.dockerenv")) {
    const hostname = (await import("node:os")).hostname();
    const r = await host.run(["docker", "inspect", "--format", "{{.Config.Image}}", hostname]);
    if (r.code === 0 && r.stdout.trim()) img = r.stdout.trim();
  }
  helperImageCache = img;
  return img;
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

export function approveAndRun(planId: number, opts: ApproveOptions): RunRecord {
  if (activeRun !== null) throw new Error(`Run #${activeRun} is still in progress; one upgrade at a time.`);
  const rec = getPlan(planId);
  if (!rec?.plan) throw new Error("Plan not found");
  if (rec.status !== "ready") throw new Error(`Plan is ${rec.status}; only ready plans can run.`);
  const plan = rec.plan;
  if (plan.steps.some((s) => s.type === "exec") && !opts.acknowledgeExec) throw new Error("This plan runs commands inside containers; confirm you reviewed them.");
  if (plan.risk === "manual_steps" && !opts.acknowledgeManual) throw new Error("This plan has manual-risk steps; confirm you reviewed them.");
  const found = findContainer(rec.containerName);
  if (!found) throw new Error("Container no longer exists; rescan first.");
  if (found.container.tag !== rec.fromTag) throw new Error(`Container now runs ${found.container.tag}, not ${rec.fromTag}; re-plan.`);

  const stepStatus: Record<string, StepStatus> = Object.fromEntries(plan.steps.map((s) => [s.id, "pending" as StepStatus]));
  const runId = createRun(planId, rec.containerName, plan.steps, stepStatus);
  updatePlan(planId, { status: "approved" });
  activeRun = runId;
  void execute(runId, planId, stepStatus, found);
  return getRun(runId)!;
}

async function execute(runId: number, planId: number, stepStatus: Record<string, StepStatus>, found: NonNullable<ReturnType<typeof findContainer>>) {
  const rec = getPlan(planId)!;
  const settings = getSettings();
  const logLine = makeLogger(runId);
  const setStep = (id: string, status: StepStatus) => {
    stepStatus[id] = status;
    updateRun(runId, { stepStatus });
    emit(runId, { type: "step", stepId: id, status });
  };
  const saveState = (s: RunState) => updateRun(runId, { state: s });
  const ex = new Executor({
    host: getHost(), runId, plan: rec.plan!, container: found.container, stack: found.stack, answers: getAnswers(planId),
    backupDir: settings.backupDir, helperImage: await helperImage(), log: logLine, setStep, saveState,
  });
  try {
    await ex.run();
    updateRun(runId, { status: "succeeded", finished: true, state: ex.state });
    emit(runId, { type: "run", status: "succeeded" });
    void notify(`✅ ${rec.containerName} upgraded to ${rec.toTag}`, `PatchPilot run #${runId} succeeded.`);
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
        void notify(`↩ ${rec.containerName} upgrade rolled back`, `Run #${runId} failed (${msg}) and PatchPilot restored the previous version.`);
      } catch (re) {
        const rmsg = `${msg}; ROLLBACK ALSO FAILED: ${(re as Error).message}`;
        logLine({ stream: "error", line: rmsg, stepId: "rollback" });
        updateRun(runId, { status: "failed", error: rmsg, finished: true, state: ex.state });
        emit(runId, { type: "run", status: "failed", error: rmsg });
        void notify(`❌ ${rec.containerName} upgrade failed and rollback failed`, `Run #${runId}: ${rmsg}. Backups are in ${settings.backupDir}.`);
      }
    } else {
      for (const [id, st] of Object.entries(stepStatus)) if (st === "pending") stepStatus[id] = "skipped";
      updateRun(runId, { status: "failed", error: msg, stepStatus, finished: true, state: ex.state });
      emit(runId, { type: "run", status: "failed", error: msg });
      void notify(`❌ ${rec.containerName} upgrade failed`, `Run #${runId}: ${msg}. Nothing was changed.`);
    }
  } finally {
    activeRun = null;
  }
}

/** Manual rollback of a finished run (the "Roll back" button). */
export function rollbackRun(runId: number): RunRecord {
  if (activeRun !== null) throw new Error(`Run #${activeRun} is in progress.`);
  const run = getRun(runId);
  if (!run) throw new Error("Run not found");
  const state = { ...emptyState(), ...getRunState(runId) } as RunState;
  if (!state.rollbackAvailable) throw new Error("Nothing to roll back for this run.");
  const rec = getPlan(run.planId)!;
  const found = findContainer(run.containerName);
  if (!found) throw new Error("Container not found in the latest scan; rescan first.");
  activeRun = runId;
  updateRun(runId, { status: "rolling_back" });
  emit(runId, { type: "run", status: "rolling_back" });
  void (async () => {
    const logLine = makeLogger(runId);
    const settings = getSettings();
    const ex = new Executor({
      host: getHost(), runId, plan: rec.plan!, container: found.container, stack: found.stack, answers: getAnswers(run.planId),
      backupDir: settings.backupDir, helperImage: await helperImage(), log: logLine, setStep: () => {}, saveState: (s) => updateRun(runId, { state: s }), state,
    });
    try {
      await ex.rollback("requested by user");
      const stepStatus = Object.fromEntries(Object.entries(run.stepStatus).map(([k, v]) => [k, v === "ok" ? "rolled_back" : v])) as Record<string, StepStatus>;
      updateRun(runId, { status: "rolled_back", stepStatus, state: ex.state });
      emit(runId, { type: "run", status: "rolled_back" });
    } catch (e) {
      logLine({ stream: "error", line: `Rollback failed: ${(e as Error).message}`, stepId: "rollback" });
      updateRun(runId, { status: "failed", error: `Rollback failed: ${(e as Error).message}` });
      emit(runId, { type: "run", status: "failed", error: (e as Error).message });
    } finally {
      activeRun = null;
    }
  })();
  return getRun(runId)!;
}
