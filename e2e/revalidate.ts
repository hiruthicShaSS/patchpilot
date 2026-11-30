/** E2E helper: re-run the current guards on stored plans (no Gemini call). npx tsx e2e/revalidate.ts <planId...> */
import { getPlan, getPlanInternals, updatePlan } from "../src/server/db.js";
import { guardPlan } from "../src/server/plan/guards.js";
for (const id of process.argv.slice(2).map(Number)) {
  const p = getPlan(id)!;
  const g = guardPlan(p.plan!, { ...getPlanInternals(id)!.context, evidence: p.evidence });
  const status = g.blocked ? "blocked" : g.plan.questions.some((q) => !p.answered.includes(q.id)) ? "needs_answers" : "ready";
  updatePlan(id, { plan: g.plan, issues: [...g.issues, ...p.issues.filter((i) => i.message.startsWith("Reviewer:"))], status, error: null });
  console.log(`#${id} -> ${status} (${g.plan.risk})`, g.plan.steps.map((s) => s.type + (s.envSet ? JSON.stringify(s.envSet) : "")).join(" > "));
}
