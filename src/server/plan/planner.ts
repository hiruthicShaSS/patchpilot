import type { ContainerInfo, GuardIssue, PlanRecord, UpgradePlan } from "../shared/types.js";
import { createPlan, getPlan, getPlanInternals, latestScan, updatePlan } from "../db.js";
import { decrypt, encrypt } from "../crypto.js";
import { Researcher } from "../research/research.js";
import { generateJson } from "../llm/gemini.js";
import { PLANNER_SYSTEM, REVIEWER_SYSTEM, plannerPrompt, reviewerPrompt, type AnswerContext } from "../llm/prompts.js";
import { planJsonSchema, planZ, reviewJsonSchema, reviewZ } from "../llm/schema.js";
import { guardPlan, maxRisk, type PlanContext } from "./guards.js";
import { getSettings } from "../settings.js";
import { log } from "../log.js";

const researcher = new Researcher();
const inFlight = new Set<number>();
const phases = new Map<number, string>();
export const planPhase = (id: number) => phases.get(id);

export function findContainer(name: string): { container: ContainerInfo & { update?: any }; stack: ContainerInfo[] } | null {
  const scan = latestScan();
  const container = scan?.containers.find((c) => c.name === name);
  if (!scan || !container) return null;
  const stack = container.project ? scan.containers.filter((c) => c.project === container.project) : [container];
  return { container, stack };
}

/** Start planning an update. Returns immediately; the plan record is filled in the background. */
export function startPlan(containerName: string, toTag?: string): PlanRecord {
  const found = findContainer(containerName);
  if (!found) throw new Error(`Container ${containerName} not found in the latest scan. Run a scan first.`);
  const { container, stack } = found;
  const target = toTag ?? container.update?.targetTag;
  if (!target) throw new Error(`${containerName} has no known update.`);
  const updateKind = target === container.tag ? "digest" : (Object.entries(container.update?.candidates ?? {}).find(([, t]) => t === target)?.[0] as any) ?? null;
  const ctx: Omit<PlanContext, "evidence"> = { container, stack, fromTag: container.tag, toTag: target, updateKind };
  const id = createPlan({ containerName, project: container.project, service: container.service, fromTag: container.tag, toTag: target, context: ctx });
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
    const settings = getSettings();

    let answers: AnswerContext | undefined;
    if (rec.plan?.questions.length) answers = { questions: rec.plan.questions, answers: getAnswers(id) };

    // Pass 1: plan.
    phases.set(id, "plan");
    const first = await generateJson<unknown>({ model: settings.planModel, system: PLANNER_SYSTEM, prompt: plannerPrompt(ctx, { answers }), schema: planJsonSchema });
    let plan = planZ.parse(first.data) as UpgradePlan;
    let model = first.model;

    // Pass 2: independent review; one revision if it finds real problems.
    phases.set(id, "review");
    let review = reviewZ.parse((await generateJson<unknown>({ model: settings.planModel, system: REVIEWER_SYSTEM, prompt: reviewerPrompt(ctx, plan), schema: reviewJsonSchema })).data);
    const serious = review.issues.filter((i) => i.severity !== "low");
    if (review.verdict === "revise" && serious.length) {
      phases.set(id, "revise");
      const feedback = serious.map((i) => `[${i.check}] ${i.detail}`);
      const revised = await generateJson<unknown>({ model: settings.planModel, system: PLANNER_SYSTEM, prompt: plannerPrompt(ctx, { answers, previous: plan, feedback }), schema: planJsonSchema });
      plan = planZ.parse(revised.data) as UpgradePlan;
      model = revised.model;
      const second = reviewZ.parse((await generateJson<unknown>({ model: settings.planModel, system: REVIEWER_SYSTEM, prompt: reviewerPrompt(ctx, plan), schema: reviewJsonSchema })).data);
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
