import type { ContainerInfo, EvidenceSource, GuardIssue, PlanChange, PlanRecord, PlanTargetInfo, UpgradePlan } from "../shared/types.js";
import { isMajorJump } from "../versions/semver.js";
import { createPlan, getPlan, getPlanInternals, latestPlanFor, latestScan, updatePlan } from "../db.js";
import { decrypt, encrypt } from "../crypto.js";
import { Researcher, type SearchOptions } from "../research/research.js";
import { generateJson } from "../llm/gemini.js";
import { PLANNING_SYSTEM, plannerPrompt, reviewerPrompt, type AnswerContext } from "../llm/prompts.js";
import { aiProfile } from "../llm/budget.js";
import type { UsageMeter } from "../llm/gemini.js";
import { planJsonSchema, planZ, reviewJsonSchema, reviewZ } from "../llm/schema.js";
import { guardPlan, maxRisk, targetsOf, type PlanContext, type PlanTarget } from "./guards.js";
import { getApiKey, getSettings } from "../settings.js";
import { getHostRecord } from "../db.js";
import { learn, relevantMemories, rememberAnswers } from "../memory.js";
import { tagsFor, validateTarget } from "../versions/available.js";
import { upgradePath } from "../versions/path.js";
import { log } from "../log.js";

const researcher = new Researcher();
const inFlight = new Set<number>();
const phases = new Map<number, string>();
export const planPhase = (id: number) => phases.get(id);

export function findContainer(hostId: number, name: string): { container: ContainerInfo & { update?: any }; stack: ContainerInfo[] } | null {
  const scan = latestScan(hostId);
  const container = scan?.containers.find((c) => c.name === name);
  if (!scan || !container) return null;
  const stack = container.project ? scan.containers.filter((c) => c.project === container.project) : [container];
  return { container, stack };
}

/** Required stops between two versions of an image (none for most images). */
async function stopsFor(c: ContainerInfo, from: string, to: string): Promise<PlanTarget["path"]> {
  if (from === to) return undefined;
  try {
    return (await upgradePath(c.repository, from, to, await tagsFor(c.image))) ?? undefined;
  } catch (e) {
    log.warn(`Could not work out the upgrade path of ${c.name}`, e);
    return undefined;
  }
}

/** Start planning an update. Returns immediately; the plan record is filled in the background. */
export async function startPlan(hostId: number, containerName: string, toTag?: string, force = false): Promise<PlanRecord> {
  const found = findContainer(hostId, containerName);
  if (!found) throw new Error(`Container ${containerName} not found in the latest scan. Run a scan first.`);
  const { container, stack } = found;
  const target = toTag ?? container.update?.targetTag;
  if (!target) throw new Error(`${containerName} has no known update.`);
  // Any newer version the user picked is allowed, but only real, same-format tags from the registry.
  const updateKind = await validateTarget(container, target);
  if (!force) {
    const cached = latestPlanFor(hostId, containerName, target);
    if (cached && cached.scope !== "stack" && cached.fromTag === container.tag && cached.status !== "approved") return cached;
  }
  const path = await stopsFor(container, container.tag, target);
  const ctx: Omit<PlanContext, "evidence"> = { container, stack, fromTag: container.tag, toTag: target, updateKind,
    ...(path ? { targets: [{ container, fromTag: container.tag, toTag: target, updateKind, path }] } : {}) };
  const id = createPlan({ hostId, containerName, project: container.project, service: container.service, fromTag: container.tag, toTag: target, context: ctx });
  void runPlanning(id);
  return getPlan(id)!;
}

/**
 * Plan several services of one compose project together. `selections` picks containers and target
 * versions; by default every container in the project with an update, at its suggested version.
 */
export async function startStackPlan(hostId: number, project: string, selections?: Array<{ container: string; toTag?: string }>, force = false): Promise<PlanRecord> {
  const scan = latestScan(hostId);
  const stack = scan?.containers.filter((c) => c.project === project) ?? [];
  if (!stack.length) throw new Error(`Stack ${project} not found in the latest scan. Run a scan first.`);
  const picks = selections?.length
    ? selections
    : stack.filter((c) => c.update.status === "update" && c.update.targetTag).map((c) => ({ container: c.name, toTag: c.update.targetTag }));
  if (!picks.length) throw new Error(`Nothing in ${project} has an update.`);
  const targets: PlanTarget[] = [];
  for (const p of picks) {
    const c = stack.find((x) => x.name === p.container);
    if (!c) throw new Error(`${p.container} is not part of ${project}.`);
    const to = p.toTag ?? c.update.targetTag;
    if (!to) throw new Error(`${c.name} has no known update; pick a version.`);
    targets.push({ container: c, fromTag: c.tag, toTag: to, updateKind: await validateTarget(c, to), path: await stopsFor(c, c.tag, to) });
  }
  if (targets.length === 1) return startPlan(hostId, targets[0]!.container.name, targets[0]!.toTag, force);
  // Plan dependencies (databases, caches) first so the model sees them in a sensible order.
  targets.sort((a, b) => Number(Boolean(b.container.stateful.kind && b.container.stateful.kind !== "volume")) - Number(Boolean(a.container.stateful.kind && a.container.stateful.kind !== "volume")));
  const primary = targets[0]!;
  const ctx: Omit<PlanContext, "evidence"> = { container: primary.container, stack, fromTag: primary.fromTag, toTag: primary.toTag, updateKind: primary.updateKind, targets };
  const sig = (f: (t: PlanTarget) => string) => targets.map((t) => `${t.container.service ?? t.container.name}:${f(t)}`).sort().join(",");
  // Plans are cached: the same stack, versions and running tags reuse the existing plan.
  if (!force) {
    const cached = latestPlanFor(hostId, project, sig((t) => t.toTag));
    if (cached && cached.scope === "stack" && cached.fromTag === sig((t) => t.fromTag) && cached.status !== "approved") return cached;
  }
  const info: PlanTargetInfo[] = targets.map((t) => ({ containerName: t.container.name, service: t.container.service, repository: t.container.repository, fromTag: t.fromTag, toTag: t.toTag, kind: t.updateKind, via: t.path?.via }));
  const id = createPlan({ hostId, containerName: project, project, fromTag: sig((t) => t.fromTag), toTag: sig((t) => t.toTag), context: ctx, scope: "stack", targets: info });
  void runPlanning(id);
  return getPlan(id)!;
}

/**
 * A plan for a routine update without any AI call: the safety checks alone build it (backups of stateful
 * data, the tag change, pull, recreate, health check, rollback). Used for automatic new-build and patch
 * updates.
 */
export function createRoutinePlan(hostId: number, containerName: string): PlanRecord {
  const found = findContainer(hostId, containerName);
  if (!found) throw new Error(`Container ${containerName} not found in the latest scan.`);
  const { container, stack } = found;
  const u = container.update;
  if (!u?.targetTag || u.status !== "update") throw new Error(`${containerName} has no pending update.`);
  const ctx: PlanContext = { container, stack, fromTag: container.tag, toTag: u.targetTag, updateKind: u.kind, evidence: [] };
  const what = u.kind === "digest" ? `the newest build of ${u.targetTag}` : `${u.targetTag} (${u.kind})`;
  const draft: UpgradePlan = {
    summary: `Routine update of ${container.service ?? container.name} to ${what}, applied automatically.`,
    releaseNotesSummary: "", risk: "safe", riskReason: u.kind === "digest" ? "Same tag, new build." : "Patch release on the same version line.",
    targetTag: u.targetTag, breakingChanges: [], questions: [], steps: [], healthCheck: { type: "container_health", timeoutSec: 180 }, rollback: [],
    assumptions: ["Built by PatchPilot's safety checks without AI: back up, update, health-check, roll back on failure."],
  };
  const guarded = guardPlan(draft, ctx);
  const id = createPlan({ hostId, containerName, project: container.project, service: container.service, fromTag: container.tag, toTag: u.targetTag, context: { ...ctx, evidence: undefined } });
  updatePlan(id, { plan: guarded.plan, issues: guarded.issues, status: guarded.blocked ? "blocked" : "ready", model: "routine (no AI)", planned: true,
    review: { verdict: "skipped", issues: ["Routine update: built by the safety checks, no AI involved."] } });
  return getPlan(id)!;
}

/** Store answers (encrypted) and re-plan with them. */
export function answerPlan(id: number, answers: Record<string, string>): PlanRecord {
  const rec = getPlan(id);
  if (!rec?.plan) throw new Error("Plan not found");
  const internals = getPlanInternals(id)!;
  const prev: Record<string, string> = internals.answersEnc ? JSON.parse(decrypt(internals.answersEnc)) : {};
  const merged = { ...prev };
  const preview = { ...rec.answerPreview };
  for (const q of rec.plan.questions) {
    const v = answers[q.id];
    if (v === undefined || v === "") continue;
    merged[q.id] = String(v);
    preview[q.id] = q.kind === "secret" ? "••••••" : String(v);
  }
  updatePlan(id, { answersEnc: encrypt(JSON.stringify(merged)), answerPreview: preview, status: "draft" });
  const ctx = internals.context as Omit<PlanContext, "evidence">;
  const acc = getHostRecord(rec.hostId)?.accountId;
  if (acc) rememberAnswers(acc, ctx.container, rec.plan.questions, merged);
  void runPlanning(id);
  return getPlan(id)!;
}

export function getAnswers(id: number): Record<string, string> {
  const internals = getPlanInternals(id);
  return internals?.answersEnc ? JSON.parse(decrypt(internals.answersEnc)) : {};
}

/** Release notes for every target, sharing one prompt budget. */
async function gatherEvidence(base: Omit<PlanContext, "evidence">, opts: { force?: boolean; search?: SearchOptions }): Promise<EvidenceSource[]> {
  const targets = targetsOf(base);
  // Total evidence budget across targets (~4 characters per token): keeps every planning call small.
  const budget = Math.floor(60_000 / targets.length);
  const out: EvidenceSource[] = [];
  for (const t of targets) {
    const ev = await researcher.gather(t.container, t.fromTag, t.toTag, { force: opts.force, search: opts.search ? { ...opts.search, major: t.updateKind === "major" } : undefined });
    if (t.path) ev.unshift({ kind: "upgrade_guide", title: `Required upgrade path for ${t.container.repository}`, url: t.path.source,
      text: `${t.path.why} PatchPilot found these required stops in the registry: ${[t.fromTag, ...t.path.via, t.toTag].join(" -> ")}.`, fetchedAt: new Date().toISOString() });
    let used = 0;
    for (const e of ev) {
      if (used + e.text.length > budget && e.kind !== "note") continue;
      used += e.text.length;
      out.push(targets.length > 1 ? { ...e, title: `[${t.container.service ?? t.container.name}] ${e.title}` } : e);
    }
  }
  return out;
}

export async function runPlanning(id: number, opts: { refresh?: boolean } = {}): Promise<void> {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const rec = getPlan(id)!;
    const internals = getPlanInternals(id)!;
    const base = internals.context as Omit<PlanContext, "evidence">;
    updatePlan(id, { error: null });
    const accountId = getHostRecord(rec.hostId)?.accountId;
    if (!accountId) throw new Error("Host no longer exists");
    const settings = getSettings(accountId);
    const key = getApiKey(accountId)?.key;
    if (!key) throw new Error("No Gemini API key configured. Add one in Settings.");
    const profile = aiProfile(settings);
    const meter = (purpose: UsageMeter["purpose"]): UsageMeter => ({ accountId, planId: id, purpose });
    phases.set(id, "research");
    // Release notes are cached per image and version pair; "Refresh" re-fetches everything.
    const evidence = rec.evidence.length && !opts.refresh
      ? rec.evidence
      : await gatherEvidence(base, { force: opts.refresh, search: { key, model: settings.fastModel, when: profile.webSearch, meter: meter("research") } });
    updatePlan(id, { evidence });
    const ctx: PlanContext = { ...base, evidence };
    const user = {
      aboutYou: settings.aboutYou,
      memories: settings.learning ? relevantMemories(accountId, base.container).map((m) => `(${m.scope}) ${m.text}`) : [],
    };

    let answers: AnswerContext | undefined;
    if (rec.plan?.questions.length) answers = { questions: rec.plan.questions, answers: getAnswers(id) };

    // Pass 1: plan.
    phases.set(id, "plan");
    const planCall = (prompt: string, purpose: "plan" | "revise") =>
      generateJson<unknown>({ ...profile.plan, system: PLANNING_SYSTEM, prompt, schema: planJsonSchema, key, meter: meter(purpose) });
    const reviewCall = (p: UpgradePlan) =>
      generateJson<unknown>({ ...profile.review, system: PLANNING_SYSTEM, prompt: reviewerPrompt(ctx, p, user), schema: reviewJsonSchema, key, meter: meter("review") });
    const first = await planCall(plannerPrompt(ctx, { answers, user }), "plan");
    let plan = planZ.parse(first.data) as UpgradePlan;
    let model = first.model;

    // Pass 2: independent review, skipped for plans the guards fully cover (cheap, stateless, no
    // breaking changes) unless the cost mode says "always". One revision when it finds real problems.
    const targets = targetsOf(ctx);
    const risky = plan.risk !== "safe" || plan.breakingChanges.some((b) => b.appliesToThisSetup) || plan.steps.some((s) => s.type === "exec")
      || targets.some((t) => t.container.stateful.kind || t.updateKind === "major") || plan.questions.length > 0;
    let review: { verdict: "ok" | "revise" | "downgrade"; suggestedRisk: UpgradePlan["risk"]; issues: Array<{ check: string; severity: "high" | "medium" | "low"; detail: string }> } =
      { verdict: "ok", suggestedRisk: plan.risk, issues: [] };
    let reviewed = false;
    if (profile.reviewWhen === "always" || risky) {
      phases.set(id, "review");
      review = reviewZ.parse((await reviewCall(plan)).data);
      reviewed = true;
      const serious = review.issues.filter((i) => (profile.reviseOn as string[]).includes(i.severity));
      if (review.verdict === "revise" && serious.length) {
        phases.set(id, "revise");
        const feedback = serious.map((i) => `[${i.check}] ${i.detail}`);
        const revised = await planCall(plannerPrompt(ctx, { answers, previous: plan, feedback, user }), "revise");
        plan = planZ.parse(revised.data) as UpgradePlan;
        model = revised.model;
        const second = reviewZ.parse((await reviewCall(plan)).data);
        review = { ...second, issues: [...second.issues] };
        if (second.verdict === "revise" && second.issues.some((i) => i.severity === "high")) {
          plan.risk = maxRisk(plan.risk, "manual_steps");
        }
      }
      if (review.verdict !== "ok") plan.risk = maxRisk(plan.risk, review.suggestedRisk);
    }

    phases.set(id, "guard");
    // Pass 3: deterministic guards — these win over anything the model said.
    const guarded = guardPlan(plan, ctx);
    const issues: GuardIssue[] = [
      ...guarded.issues,
      ...review.issues.filter((i) => i.severity !== "low").map((i) => ({ level: "warning" as const, message: `Reviewer: ${i.detail}` })),
    ];
    const answeredIds = new Set(Object.keys(getAnswers(id)));
    const unanswered = guarded.plan.questions.filter((q) => !answeredIds.has(q.id));
    const status: PlanRecord["status"] = guarded.blocked ? "blocked" : unanswered.length ? "needs_answers" : "ready";
    updatePlan(id, {
      plan: guarded.plan,
      issues,
      review: reviewed
        ? { verdict: review.verdict, issues: review.issues.map((i) => `${i.severity}: [${i.check}] ${i.detail}`) }
        : { verdict: "skipped", issues: ["Low-risk plan: the automatic safety checks cover it, so the second AI review was skipped to save cost."] },
      status,
      model,
      planned: true,
    });
  } catch (e) {
    log.error(`Planning ${id} failed`, e);
    updatePlan(id, { status: "error", error: (e as Error).message });
  } finally {
    inFlight.delete(id);
    phases.delete(id);
  }
}

export function isPlanning(id: number) {
  return inFlight.has(id);
}

/** Reject a plan; the reason (if any) becomes a lesson for future plans. */
export function rejectPlan(id: number, reason?: string) {
  const rec = getPlan(id);
  if (!rec) throw new Error("Plan not found");
  updatePlan(id, { status: "rejected" });
  const ctx = getPlanInternals(id)?.context as Omit<PlanContext, "evidence"> | undefined;
  const acc = getHostRecord(rec.hostId)?.accountId;
  if (acc && ctx && reason?.trim()) {
    void learn(acc, ctx.container, `The user REJECTED the plan to upgrade ${rec.containerName} from ${rec.fromTag} to ${rec.toTag}.
Their reason: ${reason.trim()}
Plan summary: ${rec.plan?.summary ?? ""}
Steps: ${(rec.plan?.steps ?? []).map((s) => `${s.type}: ${s.title}`).join("; ")}`, { planId: id });
  }
}

/**
 * The containers a plan acts on, looked up fresh from the latest scan (container IDs change on
 * recreate). `targets` are the services being upgraded; `container` is the primary one.
 */
export function resolvePlanContainers(rec: PlanRecord): { container: ContainerInfo & { update?: any }; stack: ContainerInfo[]; targets: Array<ContainerInfo & { update?: any }> } | null {
  const scan = latestScan(rec.hostId);
  if (!scan) return null;
  const names = rec.scope === "stack" ? (rec.targets ?? []).map((t) => t.containerName) : [rec.containerName];
  const targets = names.map((n) => scan.containers.find((c) => c.name === n)).filter(Boolean) as Array<ContainerInfo & { update?: any }>;
  if (targets.length !== names.length || !targets.length) return null;
  const container = targets[0]!;
  const stack = container.project ? scan.containers.filter((c) => c.project === container.project) : [container];
  return { container, stack, targets };
}

/**
 * Plain-language description of what a plan changes, per service, plus what is NOT included
 * (a newer major the plan doesn't move to). Shown before approval and after the run.
 */
export function planChanges(rec: PlanRecord): PlanChange[] {
  const ctx = getPlanInternals(rec.id)?.context as Omit<PlanContext, "evidence"> | undefined;
  const targets: PlanTargetInfo[] = rec.scope === "stack" && rec.targets?.length
    ? rec.targets
    : [{ containerName: rec.containerName, service: rec.service, repository: ctx?.container.repository ?? rec.containerName, fromTag: rec.fromTag, toTag: rec.toTag, kind: ctx?.updateKind ?? null, via: ctx?.targets?.[0]?.path?.via }];
  const scan = latestScan(rec.hostId);
  return targets.map((t) => {
    const now = scan?.containers.find((c) => c.name === t.containerName);
    const kind = t.kind ?? (t.fromTag === t.toTag ? "digest" : null);
    const upgrade = kind === "major" || isMajorJump(t.fromTag, t.toTag);
    return {
      ...t,
      kind,
      upgrade,
      currentTag: now?.tag,
      // A newer major than what this plan moves to, still available afterwards.
      notIncluded: now?.update?.majorAvailable && now.update.majorAvailable !== t.toTag ? now.update.majorAvailable : undefined,
      // Only these need a dump and restore across major versions.
      database: ["postgres", "mysql", "mariadb", "mongo"].includes(now?.stateful.kind ?? ""),
    };
  });
}
