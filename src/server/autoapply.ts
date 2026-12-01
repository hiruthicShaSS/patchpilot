/**
 * Automatic updates. Off by default. When an account allows it, routine updates (a new build of the same
 * tag, a patch, optionally a minor) are planned and applied on their own, one at a time per host:
 *
 * - majors are never automatic;
 * - releases younger than the minimum age wait, unless they fix a vulnerability in the running version;
 * - digest and patch updates use a deterministic plan (backups, pull, recreate, health check; no AI);
 *   minor updates get an AI plan and only run if it comes back low risk (no commands, no questions,
 *   no breaking changes that apply);
 * - a failed automatic run rolls back immediately, and that version is not retried until a newer one
 *   appears;
 * - an optional window ("02-05") limits when this happens.
 */
import type { ContainerInfo, PlanRecord, UpdateInfo } from "./shared/types.js";
import { getPlan, getSetting, latestScan, setSetting } from "./db.js";
import { getHostById, getSettings } from "./settings.js";
import { isMature } from "./intel.js";
import { createRoutinePlan, startPlan } from "./plan/planner.js";
import { activeRunId, approveAndRun, waitForRun } from "./runs.js";
import { scan } from "./scanner.js";
import { notify } from "./notify.js";
import { log } from "./log.js";

export type AutoPolicy = "off" | "digest" | "patch" | "minor";
const RANK: Record<AutoPolicy, number> = { off: 0, digest: 1, patch: 2, minor: 3 };
const KIND_RANK: Record<string, number> = { digest: 1, patch: 2, minor: 3, major: 9 };

/** The policy for one container: its `patchpilot.auto` label wins over the account setting. */
export function policyFor(c: Pick<ContainerInfo, "autoPolicy">, account: AutoPolicy): AutoPolicy {
  return c.autoPolicy && c.autoPolicy in RANK ? c.autoPolicy : account;
}

/** Is `now` inside a window like "02-05" (server local time; "22-04" wraps midnight; "" = always)? */
export function inWindow(window: string, now = new Date()): boolean {
  const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(window.trim());
  if (!m) return true;
  const [from, to, h] = [Number(m[1]) % 24, Number(m[2]) % 24, now.getHours()];
  return from === to ? true : from < to ? h >= from && h < to : h >= from || h < to;
}

type Scanned = ContainerInfo & { update: UpdateInfo };

/** Containers whose pending update may be applied automatically right now, and why the others wait. */
export function autoCandidates(containers: Scanned[], account: AutoPolicy, maturityDays: number, skip: Record<string, string>, now = Date.now()) {
  const ok: Scanned[] = [];
  const waiting: string[] = [];
  for (const c of containers) {
    const u = c.update;
    if (u.status !== "update" || !u.kind || !u.targetTag) continue;
    const policy = policyFor(c, account);
    if (RANK[policy] === 0 || (KIND_RANK[u.kind] ?? 9) > RANK[policy]) continue;
    if (!c.project || !c.configFiles.length) continue;
    if (c.releaseGroup?.length) continue; // services that ship together are planned together, by hand
    if (skip[`${c.name}@${u.targetTag}`]) continue;
    if (!isMature(u, maturityDays, now)) {
      waiting.push(`${c.name} ${u.targetTag} (new release)`);
      continue;
    }
    ok.push(c);
  }
  return { ok, waiting };
}

/** Is a plan safe to run with nobody watching? */
export function autoSafe(rec: PlanRecord): string | null {
  const p = rec.plan;
  if (rec.status !== "ready" || !p) return `plan is ${rec.status}`;
  if (p.risk !== "safe" && p.risk !== "needs_backup") return `risk is ${p.risk}`;
  if (p.steps.some((s) => s.type === "exec")) return "it runs commands inside a container";
  if (p.questions.length) return "it needs answers";
  if (p.breakingChanges.some((b) => b.appliesToThisSetup)) return "a breaking change applies to this setup";
  if (rec.issues.some((i) => i.level === "error")) return "the safety checks found a problem";
  return null;
}

const skipKey = (hostId: number) => `h${hostId}:autoskip`;
const readSkip = (hostId: number): Record<string, string> => {
  try {
    return JSON.parse(getSetting(skipKey(hostId)) ?? "{}");
  } catch {
    return {};
  }
};

async function waitForPlan(id: number, timeoutMs = 10 * 60_000): Promise<PlanRecord> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rec = getPlan(id)!;
    if (rec.status !== "draft") return rec;
    if (Date.now() > until) throw new Error("planning took too long");
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const running = new Set<number>();
const lastRun = new Map<number, number>();

/** Called by the scheduler every 15 minutes: run once per day, inside the window, when enabled. */
export function maybeAutoApply(hostId: number) {
  const { rec } = getHostById(hostId);
  const s = getSettings(rec.accountId);
  const scanned = latestScan(hostId)?.containers ?? [];
  const anyLabel = scanned.some((c) => c.autoPolicy && c.autoPolicy !== "off");
  if (s.autoUpdate === "off" && !anyLabel) return;
  if (!inWindow(s.autoWindow)) return;
  if (Date.now() - (lastRun.get(hostId) ?? 0) < 20 * 3600_000) return;
  lastRun.set(hostId, Date.now());
  void autoApply(hostId).catch((e) => log.error(`Automatic updates on host ${hostId} failed`, e));
}

export async function autoApply(hostId: number): Promise<{ applied: string[]; failed: string[]; skipped: string[] }> {
  const out = { applied: [] as string[], failed: [] as string[], skipped: [] as string[] };
  if (running.has(hostId)) return out;
  running.add(hostId);
  try {
    const { rec: host } = getHostById(hostId);
    const s = getSettings(host.accountId);
    // Work from a fresh scan.
    const last = latestScan(hostId);
    if (!last?.finishedAt || Date.now() - Date.parse(last.finishedAt) > 3 * 3600_000) await scan(hostId);
    const skip = readSkip(hostId);
    const { ok, waiting } = autoCandidates(latestScan(hostId)?.containers ?? [], s.autoUpdate, s.maturityDays, skip);
    for (const c of ok) {
      if (activeRunId(hostId) !== null) {
        out.skipped.push(`${c.name}: another upgrade is running`);
        break;
      }
      const label = `${c.name} ${c.tag} → ${c.update.targetTag}`;
      try {
        const plan = c.update.kind === "minor" ? await waitForPlan((await startPlan(hostId, c.name, c.update.targetTag)).id) : createRoutinePlan(hostId, c.name);
        const unsafe = autoSafe(plan);
        if (unsafe) {
          out.skipped.push(`${label}: ${unsafe}`);
          skip[`${c.name}@${c.update.targetTag}`] = new Date().toISOString();
          continue;
        }
        const run = approveAndRun(plan.id, {}, { auto: true });
        const done = await waitForRun(run.id);
        if (done.status === "succeeded") out.applied.push(label);
        else {
          out.failed.push(`${label} (${done.status}${done.error ? `: ${done.error}` : ""})`);
          skip[`${c.name}@${c.update.targetTag}`] = new Date().toISOString();
        }
      } catch (e) {
        out.failed.push(`${label}: ${(e as Error).message}`);
        skip[`${c.name}@${c.update.targetTag}`] = new Date().toISOString();
      }
    }
    setSetting(skipKey(hostId), JSON.stringify(skip));
    if (out.applied.length || out.failed.length || out.skipped.length) {
      const lines = [
        ...out.applied.map((x) => `✅ ${x}`),
        ...out.failed.map((x) => `↩ ${x}, rolled back`),
        ...out.skipped.map((x) => `⏭ ${x}`),
        ...(waiting.length ? [`⏳ waiting for newer releases to mature: ${waiting.join(", ")}`] : []),
      ];
      void notify(host.accountId, `PatchPilot automatic updates on ${host.name}: ${out.applied.length} applied${out.failed.length ? `, ${out.failed.length} rolled back` : ""}`, lines.join("\n"));
    }
    log.info(`Automatic updates on host ${hostId}: ${out.applied.length} applied, ${out.failed.length} failed, ${out.skipped.length} skipped, ${waiting.length} waiting`);
    return out;
  } finally {
    running.delete(hostId);
  }
}
