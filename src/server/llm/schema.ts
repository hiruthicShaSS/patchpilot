import { z } from "zod";
import { STEP_TYPES } from "../shared/types.js";

const str = (description: string) => ({ type: "string", description });

export const stepJsonSchema = {
  type: "object",
  properties: {
    id: str("Short unique id like s1, s2 (rollback steps: r1, r2)."),
    type: { type: "string", enum: [...STEP_TYPES], description: "Only these typed steps can be executed." },
    title: str("Imperative one-line title."),
    why: str("Why this step is needed, referencing evidence when relevant."),
    verify: str("How PatchPilot confirms this step worked (e.g. 'dump file is non-empty', 'container runs image X')."),
    service: str("Compose service name the step acts on."),
    container: str("Container name for backup/exec/wait_healthy/verify_http/restore steps."),
    backupKind: { type: "string", enum: ["postgres", "mysql", "mongo", "redis", "volume"] },
    volume: str("Volume name for volume backups/restores."),
    image: str("edit_compose: the full new image reference (same repository, new tag)."),
    envSet: {
      type: "array",
      description: "edit_compose: environment variables to add or change. Use {{answer:<questionId>}} for user-supplied values.",
      items: { type: "object", properties: { name: { type: "string" }, value: { type: "string" } }, required: ["name", "value"] },
    },
    volumeSwap: {
      type: "object",
      description: "edit_compose: point the service at a NEW named volume (old one is kept untouched). Used for DB major upgrades.",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
    },
    command: { type: "array", items: { type: "string" }, description: "exec: argv run inside the container. Shown to the user verbatim." },
    url: str("verify_http: URL reachable from inside the container's network namespace, e.g. http://localhost:8080/health."),
    expectStatus: { type: "integer" },
    timeoutSec: { type: "integer", minimum: 5, maximum: 1800 },
    backupStepId: str("restore: id of the backup step whose artifact is restored."),
    questionId: str("ask_user: id of the question being asked."),
  },
  required: ["id", "type", "title", "why", "verify"],
};

export const planJsonSchema = {
  type: "object",
  properties: {
    summary: str("Two or three sentences: what changes and what PatchPilot will do."),
    releaseNotesSummary: str("Concise summary of the relevant release notes, only from evidence."),
    risk: { type: "string", enum: ["safe", "needs_backup", "manual_steps", "blocked"] },
    riskReason: str("One sentence justifying the risk level."),
    targetTag: str("The tag being upgraded to."),
    breakingChanges: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          appliesToThisSetup: { type: "boolean" },
          why: str("Why it does or doesn't apply, referring to the container's actual setup."),
          citation: {
            type: "object",
            properties: { url: str("Evidence URL."), excerpt: str("Verbatim excerpt copied from the evidence (max ~300 chars).") },
            required: ["url", "excerpt"],
          },
        },
        required: ["title", "appliesToThisSetup", "why", "citation"],
      },
    },
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: str("Short id like q1."),
          prompt: str("The question shown to the user."),
          kind: { type: "string", enum: ["text", "secret", "email", "url", "choice"] },
          options: { type: "array", items: { type: "string" } },
          why: str("Why PatchPilot can't determine this itself."),
          envVar: str("The environment variable the answer will populate, if any."),
        },
        required: ["id", "prompt", "kind", "why"],
      },
    },
    steps: { type: "array", items: stepJsonSchema },
    healthCheck: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["container_health", "http"] },
        url: { type: "string" },
        expectStatus: { type: "integer" },
        timeoutSec: { type: "integer", minimum: 10, maximum: 1800 },
      },
      required: ["type", "timeoutSec"],
    },
    rollback: { type: "array", items: stepJsonSchema },
    assumptions: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "releaseNotesSummary", "risk", "riskReason", "targetTag", "breakingChanges", "questions", "steps", "healthCheck", "rollback", "assumptions"],
};

export const reviewJsonSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ok", "revise", "downgrade"] },
    suggestedRisk: { type: "string", enum: ["safe", "needs_backup", "manual_steps", "blocked"] },
    issues: {
      type: "array",
      items: {
        type: "object",
        properties: {
          check: str("Which checklist item failed."),
          severity: { type: "string", enum: ["high", "medium", "low"] },
          detail: str("What is wrong and how to fix it."),
        },
        required: ["check", "severity", "detail"],
      },
    },
  },
  required: ["verdict", "suggestedRisk", "issues"],
};

export const stepZ = z.object({
  id: z.string().min(1).max(40),
  type: z.enum(STEP_TYPES),
  title: z.string().min(1),
  why: z.string().default(""),
  verify: z.string().default(""),
  service: z.string().optional(),
  container: z.string().optional(),
  backupKind: z.enum(["postgres", "mysql", "mongo", "redis", "volume"]).optional(),
  volume: z.string().optional(),
  image: z.string().optional(),
  envSet: z.array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), value: z.string() })).optional(),
  volumeSwap: z.object({ from: z.string(), to: z.string() }).optional(),
  command: z.array(z.string()).optional(),
  url: z.string().optional(),
  expectStatus: z.number().int().optional(),
  timeoutSec: z.number().int().optional(),
  backupStepId: z.string().optional(),
  questionId: z.string().optional(),
});

export const planZ = z.object({
  summary: z.string(),
  releaseNotesSummary: z.string(),
  risk: z.enum(["safe", "needs_backup", "manual_steps", "blocked"]),
  riskReason: z.string(),
  targetTag: z.string(),
  breakingChanges: z.array(z.object({
    title: z.string(),
    appliesToThisSetup: z.boolean(),
    why: z.string(),
    citation: z.object({ url: z.string(), excerpt: z.string() }),
  })),
  questions: z.array(z.object({
    id: z.string().min(1),
    prompt: z.string(),
    kind: z.enum(["text", "secret", "email", "url", "choice"]),
    options: z.array(z.string()).optional(),
    why: z.string(),
    envVar: z.string().optional(),
  })),
  steps: z.array(stepZ),
  healthCheck: z.object({
    type: z.enum(["container_health", "http"]),
    url: z.string().optional(),
    expectStatus: z.number().int().optional(),
    timeoutSec: z.number().int().min(5).max(3600),
  }),
  rollback: z.array(stepZ),
  assumptions: z.array(z.string()),
});

export const reviewZ = z.object({
  verdict: z.enum(["ok", "revise", "downgrade"]),
  suggestedRisk: z.enum(["safe", "needs_backup", "manual_steps", "blocked"]),
  issues: z.array(z.object({ check: z.string(), severity: z.enum(["high", "medium", "low"]), detail: z.string() })),
});
