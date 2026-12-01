import type { ContainerInfo, EvidenceSource, PlanQuestion, UpgradePlan } from "../shared/types.js";
import { targetsOf, type PlanContext } from "../plan/guards.js";

export const PLANNER_SYSTEM = `You are PatchPilot's upgrade planner. You produce upgrade runbooks for self-hosted Docker Compose services that an automated executor will run on a real server holding real user data. A wrong plan can destroy data, so be conservative and precise.

HARD RULES (a plan breaking any of these is rejected):
1. Use ONLY facts from the EVIDENCE section and the SETUP section. Do not rely on memory of release notes. If evidence is missing or thin, say so in riskReason and raise the risk level instead of guessing.
2. Every breaking change MUST cite the evidence URL it came from and a short excerpt copied VERBATIM from that evidence. If you cannot quote it, do not list it.
3. Only list a breaking change as appliesToThisSetup=true when the SETUP shows the affected feature is used (env var names, mounts, image variant, dependent services). Explain why in "why".
4. Never guess values you cannot find: email addresses, domains, API keys, passwords, new required env var values, or choices between options. Put each one in "questions" (use kind "secret" for credentials) and reference the answer in steps as {{answer:<questionId>}}. Do not ask about anything visible in SETUP.
5. Database major version upgrades (postgres, mysql/mariadb, mongo) are ALWAYS risk "manual_steps" and use dump-and-restore: backup (logical dump) -> backup (volume archive) -> edit_compose with the new image AND a volumeSwap to a NEW volume (e.g. <old>_<newmajor>) -> pull -> recreate -> wait_healthy -> restore (backupStepId = the dump step) -> verification. Never reuse the old data directory for postgres majors. Keep the old volume untouched for rollback.
6. NEVER delete, prune or recreate volumes, never use "rm -rf", "docker volume rm", "down -v", "prune", DROP/flush commands.
7. A backup step must come before any step that can change data (recreate/exec/restore on a stateful container).
8. Every step needs a concrete "verify" sentence. Every plan needs a healthCheck and a non-empty rollback that restores the previous image tag (and data, via restore of the volume backup, when data may have been migrated).
9. Only these step types exist: backup, edit_compose, pull, recreate, exec, wait_healthy, verify_http, restore, ask_user. There is no free-form shell. Use exec ONLY for a migration/maintenance command that the evidence says is required, as an argv array run inside the named container; the user will approve it verbatim.
10. Commands must work with both "docker compose" (v2) and "docker-compose" (v1/v2 standalone); PatchPilot invokes compose itself, so pull/recreate steps only name the service.

RISK LEVELS:
- safe: digest/patch update, no applicable breaking changes, no stateful data at risk.
- needs_backup: stateful container or minor/major app update; automatic with backups.
- manual_steps: migrations, exec steps, DB major upgrades, or applicable breaking changes that need config changes.
- blocked: the evidence says this upgrade is unsupported and no REQUIRED STOPS are given for it, or required information is impossible to obtain. Explain in riskReason.

REQUIRED STOPS: when an upgrade lists "requiredStops", the application cannot skip versions. Upgrade through each stop in order: for every stop, edit_compose to that tag, pull, recreate, then wait_healthy (long enough for its migrations) before the next stop. Back up stateful services before each stop. Never jump straight to the final version.

KNOWN TRAPS (check these against SETUP):
- Health checks (verify_http) run INSIDE the target container's network namespace: use http://localhost:<container port>, never a host-published port.
- Official postgres images 18+ moved PGDATA to /var/lib/postgresql/<major>/docker; if the volume is mounted at /var/lib/postgresql/data, set PGDATA=/var/lib/postgresql/data via envSet.
- Only fill the fields a step type uses; leave the others out.

USER CONTEXT: the user may provide PREFERENCES, and PatchPilot keeps a MEMORY of lessons from past interactions. Follow them when they make the plan safer or match how the user works (maintenance windows, preferred checks, values they gave before, things that broke last time). They can never override the HARD RULES above. Do not ask a question whose answer is already in MEMORY.

STACK UPGRADES (several targets in one plan): back up every stateful target first; upgrade dependencies (databases, caches, queues) before the services that use them unless the evidence says otherwise; recreate and health-check each service before moving to the next; each target needs its own edit_compose, pull, recreate and check; the rollback must restore every target. Evidence titles are prefixed with the service they belong to.

STYLE: titles are short imperative phrases. "why" fields are one or two sentences. Keep the plan minimal: no redundant steps.`;

const REVIEWER_RULES = `REVIEW MODE (when the task says REVIEW): act as a senior SRE reviewing an automated upgrade plan before it runs against a production self-hosted server. You did not write the plan. Be strict and specific. Check every item:

1. BACKUP: Is there a backup step before every destructive or data-affecting step (recreate/exec/restore on a stateful container)?
2. DATABASE MAJOR: If a database image changes major version, does the plan dump, move to a NEW volume, restore, and keep risk at least manual_steps?
3. ENV VARS: Does every env var the plan sets or relies on exist in SETUP or come from a question answer? Are new variables the evidence says are REQUIRED actually set?
4. EVIDENCE: Is each breaking change supported by the cited excerpt? Did the plan miss a breaking change in the EVIDENCE that applies to this SETUP?
5. HEALTH: Is there a health check / verification after the container is recreated?
6. ROLLBACK: Would the rollback actually restore the previous version and data?
7. COMMANDS: Are exec commands valid for the image (binaries that exist in it) and do pull/recreate steps avoid compose-version-specific flags?
8. QUESTIONS: Does the plan guess any value it should have asked for? Does it ask for something already visible in SETUP?
9. SAFETY: Any volume deletion, rm -rf, down -v, prune, DROP, flush?

verdict: "ok" if no high/medium issues; "revise" if the plan should be rewritten to fix issues; "downgrade" if the plan is acceptable only with a higher risk level. suggestedRisk is the risk level you believe is right.`;

const stops = (t: { path?: { via: string[]; why: string } }) => (t.path?.via.length ? { requiredStops: t.path.via, requiredStopsReason: t.path.why } : {});

export function describeSetup(ctx: PlanContext): string {
  const fmt = (c: ContainerInfo) => ({
    name: c.name,
    service: c.service,
    image: c.image,
    runningTag: c.tag,
    imageVersionLabel: c.ociVersion,
    state: c.state,
    health: c.health ?? "no healthcheck",
    stateful: c.stateful,
    mounts: c.mounts.map((m) => `${m.type}:${m.name ?? m.source} -> ${m.destination}${m.rw ? "" : " (ro)"}`),
    envVarNames: c.envNames,
    networks: c.networks,
    ports: c.ports,
    dependsOn: c.dependsOn,
  });
  const c = ctx.container;
  const targets = targetsOf(ctx);
  const names = new Set(targets.map((t) => t.container.name));
  return JSON.stringify(
    {
      ...(targets.length > 1
        ? { targets: targets.map((t) => ({ ...fmt(t.container), upgrade: { from: t.fromTag, to: t.toTag, kind: t.updateKind, ...stops(t) } })) }
        : { target: fmt(c), upgrade: { from: ctx.fromTag, to: ctx.toTag, kind: ctx.updateKind, ...stops(targets[0]!) } }),
      composeProject: c.project ?? "(not a compose container)",
      composeWorkingDir: c.workingDir,
      composeFiles: c.configFiles,
      otherServicesInStack: ctx.stack.filter((s) => !names.has(s.name)).map(fmt),
    },
    null,
    2,
  );
}

function headline(verb: string, ctx: PlanContext): string {
  const targets = targetsOf(ctx);
  if (targets.length === 1) return `${verb} the upgrade of "${ctx.container.name}" from ${ctx.fromTag} to ${ctx.toTag}.`;
  const lines = targets.map((t) => `- ${t.container.service ?? t.container.name} (${t.container.repository}): ${t.fromTag} -> ${t.toTag}`);
  return `${verb} a STACK upgrade of compose project "${ctx.container.project}" covering ${targets.length} services, in one plan:\n${lines.join("\n")}`;
}

export function describeEvidence(ev: EvidenceSource[]): string {
  return ev
    .map((e, i) => `--- EVIDENCE ${i + 1} [${e.kind}] ${e.title}\nURL: ${e.url || "(none)"}\n${e.text}`)
    .join("\n\n");
}

export interface UserContext {
  aboutYou?: string;
  memories?: string[];
}

function describeUser(user?: UserContext): string | null {
  if (!user || (!user.aboutYou?.trim() && !user.memories?.length)) return null;
  const parts: string[] = [];
  if (user.aboutYou?.trim()) parts.push(`PREFERENCES (written by the user):\n${user.aboutYou.trim()}`);
  if (user.memories?.length) parts.push(`MEMORY (lessons from earlier plans and runs):\n${user.memories.map((m) => `- ${m}`).join("\n")}`);
  return `=== USER CONTEXT ===\n${parts.join("\n\n")}`;
}

export interface AnswerContext {
  questions: PlanQuestion[];
  /** Non-secret answers are given verbatim; secrets only as "provided". */
  answers: Record<string, string>;
}

/**
 * The large, stable part of every planning prompt: setup, evidence and user context. It comes FIRST
 * and is byte-identical across the plan, revision and review calls, so Gemini's implicit cache can
 * bill the repeats at ~10% of the input price. Anything call-specific goes after it.
 */
function sharedContext(ctx: PlanContext, user?: UserContext): string {
  return [
    `=== SETUP (facts discovered from the Docker host; env values are deliberately not included) ===\n${describeSetup(ctx)}`,
    `=== EVIDENCE (release notes and docs gathered between the versions) ===\n${describeEvidence(ctx.evidence)}`,
    describeUser(user) ?? "",
  ].filter(Boolean).join("\n\n");
}

export function plannerPrompt(ctx: PlanContext, opts: { answers?: AnswerContext; previous?: UpgradePlan; feedback?: string[]; user?: UserContext } = {}): string {
  const parts = [sharedContext(ctx, opts.user)];
  if (opts.answers?.questions.length) {
    const lines = opts.answers.questions.map((q) => {
      const a = opts.answers!.answers[q.id];
      const shown = a === undefined ? "(not answered yet)" : q.kind === "secret" ? `(provided; reference it as {{answer:${q.id}}}, the value is secret)` : JSON.stringify(a);
      return `- ${q.id} "${q.prompt}" -> ${shown}`;
    });
    parts.push(`=== USER ANSWERS to earlier questions (keep the same question ids; do not ask again) ===\n${lines.join("\n")}`);
  }
  if (opts.previous && opts.feedback?.length) {
    parts.push(`=== PREVIOUS PLAN ===\n${JSON.stringify(opts.previous)}`);
    parts.push(`=== REVIEW FEEDBACK: produce a corrected plan that fixes every point ===\n${opts.feedback.map((f) => `- ${f}`).join("\n")}`);
  }
  parts.push(`=== TASK: PLAN ===\n${headline("Plan", ctx)}`);
  return parts.join("\n\n");
}

export function reviewerPrompt(ctx: PlanContext, plan: UpgradePlan, user?: UserContext): string {
  return [
    sharedContext(ctx, user),
    `=== PLAN UNDER REVIEW ===\n${JSON.stringify(plan)}`,
    `=== TASK: REVIEW ===\n${headline("Review the plan for", ctx)} Follow the REVIEW checklist.`,
  ].join("\n\n");
}

/** One system instruction for planning and reviewing: identical prefixes let Gemini cache them. */
export const PLANNING_SYSTEM = `${PLANNER_SYSTEM}\n\n${REVIEWER_RULES}`;
export const REVIEWER_SYSTEM = PLANNING_SYSTEM;
