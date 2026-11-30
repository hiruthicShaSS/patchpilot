import type { ContainerInfo, GuardIssue, PlanRecord, UpgradePlan } from "../shared/types.js";
import { createPlan, getPlan, getPlanInternals, latestScan, updatePlan } from "../db.js";
import { decrypt, encrypt } from "../crypto.js";
import { Researcher } from "../research/research.js";
import { generateJson } from "../llm/gemini.js";
import { PLANNER_SYSTEM, REVIEWER_SYSTEM, plannerPrompt, reviewerPrompt, type AnswerContext } from "../llm/prompts.js";
import { planJsonSchema, planZ, reviewJsonSchema, reviewZ } from "../llm/schema.js";
import { guardPlan, maxRisk, type PlanContext } from "./guards.js";
import { getApiKey, getSettings } from "../settings.js";
import { getHostRecord } from "../db.js";
import { learn, relevantMemories, rememberAnswers } from "../memory.js";
import { validateTarget } from "../versions/available.js";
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

/** Start planning an update. Returns immediately; the plan record is filled in the background. */
export async function startPlan(hostId: number, containerName: string, toTag?: string): Promise<PlanRecord> {
  const found = findContainer(hostId, containerName);
  if (!found) throw new Error(`Container ${containerName} not found in the latest scan. Run a scan first.`);
  const { container, stack } = found;
  const target = toTag ?? container.update?.targetTag;
  if (!target) throw new Error(`${containerName} has no known update.`);
  // Any newer version the user picked is allowed, but only real, same-format tags from the registry.
  const updateKind = await validateTarget(container, target);
  const ctx: Omit<PlanContext, "evidence"> = { container, stack, fromTag: container.tag, toTag: target, updateKind };
  const id = createPlan({ hostId, containerName, project: container.project, service: container.service, fromTag: container.tag, toTag: target, context: ctx });
  void runPlanning(id);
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

export async function runPlanning(id: number): Promise<void> {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const rec = getPlan(id)!;
    const internals = getPlanInternals(id)!;
    const base = internals.context as Omit<PlanContext, "evidence">;
    updatePlan(id, { error: null });
    phases.set(id, "research");
    const evidence = rec.evidence.length ? rec.evidence : await researcher.gather(base.container, base.fromTag, base.toTag);
    updatePlan(id, { evidence });
    const ctx: PlanContext = { ...base, evidence };
    const accountId = getHostRecord(rec.hostId)?.accountId;
    if (!accountId) throw new Error("Host no longer exists");
    const settings = getSettings(accountId);
    const key = getApiKey(accountId)?.key;
    if (!key) throw new Error("No Gemini API key configured. Add one in Settings.");
    const user = {
      aboutYou: settings.aboutYou,
      memories: settings.learning ? relevantMemories(accountId, base.container).map((m) => `(${m.scope}) ${m.text}`) : [],
    };

    let answers: AnswerContext | undefined;
    if (rec.plan?.questions.length) answers = { questions: rec.plan.questions, answers: getAnswers(id) };

    // Pass 1: plan.
    phases.set(id, "plan");
    const first = await generateJson<unknown>({ model: settings.planModel, system: PLANNER_SYSTEM, prompt: plannerPrompt(ctx, { answers, user }), schema: planJsonSchema, key });
    let plan = planZ.parse(first.data) as UpgradePlan;
    let model = first.model;

    // Pass 2: independent review; one revision if it finds real problems.
    phases.set(id, "review");
    let review = reviewZ.parse((await generateJson<unknown>({ model: settings.planModel, system: REVIEWER_SYSTEM, prompt: reviewerPrompt(ctx, plan, user), schema: reviewJsonSchema, key })).data);
    const serious = review.issues.filter((i) => i.severity !== "low");
    if (review.verdict === "revise" && serious.length) {
      phases.set(id, "revise");
      const feedback = serious.map((i) => `[${i.check}] ${i.detail}`);
      const revised = await generateJson<unknown>({ model: settings.planModel, system: PLANNER_SYSTEM, prompt: plannerPrompt(ctx, { answers, previous: plan, feedback, user }), schema: planJsonSchema, key });
      plan = planZ.parse(revised.data) as UpgradePlan;
      model = revised.model;
      const second = reviewZ.parse((await generateJson<unknown>({ model: settings.planModel, system: REVIEWER_SYSTEM, prompt: reviewerPrompt(ctx, plan, user), schema: reviewJsonSchema, key })).data);
      review = { ...second, issues: [...second.issues] };
      if (second.verdict === "revise" && second.issues.some((i) => i.severity === "high")) {
        plan.risk = maxRisk(plan.risk, "manual_steps");
      }
    }
    if (review.verdict !== "ok") plan.risk = maxRisk(plan.risk, review.suggestedRisk);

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
      review: { verdict: review.verdict, issues: review.issues.map((i) => `${i.severity}: [${i.check}] ${i.detail}`) },
      status,
      model,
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
Steps: ${(rec.plan?.steps ?? []).map((s) => `${s.type}: ${s.title}`).join("; ")}`);
  }
}
