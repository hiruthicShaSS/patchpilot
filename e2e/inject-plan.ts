/**
 * E2E helper: inject a hand-written plan (bypassing Gemini, but NOT the guards) for a container
 * in the latest scan, so the executor can be tested without an API key.
 *   npx tsx e2e/inject-plan.ts <hostId> <container> <toTag> [verifyUrl]
 * With verifyUrl, an HTTP check is added after the health wait (e.g. a wrong port to test the pause/fix flow).
 */
import { createPlan, latestScan, updatePlan } from "../src/server/db.js";
import { guardPlan, type PlanContext } from "../src/server/plan/guards.js";
import { withTag } from "../src/server/registry/ref.js";
import type { UpgradePlan } from "../src/server/shared/types.js";

const [hostArg, name, to, verifyUrl] = process.argv.slice(2);
const hostId = Number(hostArg);
const scan = latestScan(hostId)!;
const c = scan.containers.find((x) => x.name === name)!;
if (!c || !to) throw new Error("usage: inject-plan <hostId> <container> <toTag>");
const stack = scan.containers.filter((x) => x.project === c.project);
const ctx: PlanContext = { container: c, stack, fromTag: c.tag, toTag: to, updateKind: "patch", evidence: [] };
const draft: UpgradePlan = {
  summary: `Upgrade ${c.service} from ${c.tag} to ${to} (hand-written e2e plan).`,
  releaseNotesSummary: "E2E test plan: no release notes were consulted.",
  risk: "safe", riskReason: "Test plan.", targetTag: to, breakingChanges: [], questions: [],
  steps: [
    { id: "s1", type: "edit_compose", service: c.service, image: withTag(c.image, to), title: `Set image to ${to}`, why: "Upgrade.", verify: "" },
    { id: "s2", type: "pull", service: c.service, title: "Pull image", why: "Download first.", verify: "" },
    { id: "s3", type: "recreate", service: c.service, title: "Recreate", why: "Start new version.", verify: "" },
    { id: "s4", type: "wait_healthy", service: c.service, timeoutSec: 45, title: "Wait for health", why: "Check it works.", verify: "" },
    ...(verifyUrl ? [{ id: "s5", type: "verify_http" as const, service: c.service, url: verifyUrl, expectStatus: 200, timeoutSec: 10, title: `Check ${verifyUrl}`, why: "HTTP check.", verify: "" }] : []),
  ],
  healthCheck: { type: "container_health", timeoutSec: 45 }, rollback: [], assumptions: [],
};
const g = guardPlan(draft, ctx);
const id = createPlan({ hostId, containerName: c.name, project: c.project, service: c.service, fromTag: c.tag, toTag: to, context: { ...ctx, evidence: undefined } });
updatePlan(id, { plan: g.plan, issues: g.issues, evidence: [], status: g.blocked ? "blocked" : "ready", model: "hand-written (e2e)" });
console.log(JSON.stringify({ id, status: g.blocked ? "blocked" : "ready", steps: g.plan.steps.map((s) => `${s.id}:${s.type}${s.backupKind ? ":" + s.backupKind : ""}`), issues: g.issues.map((i) => i.level + ": " + i.message) }, null, 1));
