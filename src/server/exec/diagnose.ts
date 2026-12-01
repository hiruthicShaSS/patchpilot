import { z } from "zod";
import type { Host } from "../host/host.js";
import type { ContainerInfo, Diagnosis, FailureFacts, PlanStep, PlanTargetInfo, UpgradePlan } from "../shared/types.js";
import { FORBIDDEN, containerUrl, executableText } from "../plan/guards.js";
import { generateJson, type ThinkingLevel, type UsageMeter } from "../llm/gemini.js";
import { stepJsonSchema, stepZ } from "../llm/schema.js";
import { redact, log } from "../log.js";

/** Ports a process inside the container is LISTENING on, read from /proc (no netstat needed). */
export function parseListeningPorts(procNetTcp: string): number[] {
  const ports = new Set<number>();
  for (const line of procNetTcp.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    // sl local_address rem_address st ... ; st 0A = LISTEN
    if (cols.length > 4 && cols[3] === "0A") {
      const port = parseInt(cols[1]!.split(":")[1] ?? "", 16);
      if (port > 0) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

async function inspect(host: Host, name: string): Promise<any | null> {
  const r = await host.run(["docker", "inspect", name]);
  return r.code === 0 ? JSON.parse(r.stdout)[0] ?? null : null;
}

/** Collect facts about the failing container. Every command is read-only. */
export async function gatherFacts(host: Host, t: ContainerInfo, helperImage?: string): Promise<FailureFacts> {
  let name = t.name;
  if (t.project && t.service) {
    const r = await host.run(["docker", "ps", "-a", "--filter", `label=com.docker.compose.project=${t.project}`, "--filter", `label=com.docker.compose.service=${t.service}`, "--format", "{{.Names}}"]);
    name = r.stdout.split(/\s+/).filter(Boolean)[0] ?? t.name;
  }
  const info = await inspect(host, name);
  const logs = await host.run(["docker", "logs", "--tail", "60", name]);
  const logTail = redact(logs.stdout + logs.stderr).split(/\r?\n/).filter(Boolean).slice(-60).map((l) => l.slice(0, 300));
  let listeningPorts: number[] = [];
  if (info?.State?.Status === "running") {
    let net = await host.run(["docker", "exec", name, "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"]);
    // Minimal images have no shell: read the same sockets from a helper sharing the container's network.
    if (net.code !== 0 && helperImage) net = await host.run(["docker", "run", "--rm", "--cpu-shares", "256", "--network", `container:${name}`, helperImage, "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"]);
    if (net.code === 0) listeningPorts = parseListeningPorts(net.stdout);
  }
  const recent = await host.run(["docker", "logs", "--since", "30s", "--tail", "1", name]);
  return {
    container: name,
    image: info?.Config?.Image,
    status: info?.State?.Status ?? "missing",
    exitCode: info?.State?.ExitCode,
    restarts: info?.RestartCount ?? 0,
    health: info?.State?.Health?.Status,
    exposedPorts: Object.keys(info?.Config?.ExposedPorts ?? {}).map((p) => Number(p.split("/")[0])).filter(Boolean),
    listeningPorts,
    stillLogging: Boolean((recent.stdout + recent.stderr).trim()),
    logTail,
  };
}

/** Cheap, deterministic first guess; the model refines it when a key is available. */
export function heuristicDiagnosis(step: PlanStep | null, error: string, f: FailureFacts): Diagnosis {
  const base = { facts: f, confidence: "medium" as const };
  if (f.status === "exited" || f.status === "dead" || f.restarts > 2 || f.status === "restarting") {
    return { ...base, cause: "crash", recommendation: "rollback", confidence: "high", summary: `${f.container} is ${f.status}${f.exitCode ? ` (exit ${f.exitCode})` : ""}${f.restarts ? ` after ${f.restarts} restarts` : ""}. The new version doesn't start with this setup; check the log lines below.` };
  }
  if (step?.type === "verify_http" && step.url) {
    let port = 0;
    try {
      const u = new URL(step.url);
      port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    } catch {
      /* ignore */
    }
    const others = f.listeningPorts.filter((p) => p !== port && p < 32768);
    if (port && f.listeningPorts.length && !f.listeningPorts.includes(port) && others.length >= 1) {
      const fixed = step.url.replace(/:(\d+)(?=\/|$)/, `:${others[0]}`).replace(/^(https?:\/\/[^/:]+)(?=\/|$)/, `$1:${others[0]}`);
      return {
        ...base, cause: "wrong_check", recommendation: "fix", confidence: "high",
        summary: `Nothing listens on port ${port} inside ${f.container}; the app listens on ${f.listeningPorts.join(", ")}. The check used the wrong port.`,
        fix: { explanation: `Check ${fixed} instead.`, replaceStep: { ...step, url: fixed, timeoutSec: Math.max(step.timeoutSec ?? 60, 120) } },
      };
    }
  }
  if (step && (step.type === "verify_http" || step.type === "wait_healthy") && f.status === "running" && f.stillLogging) {
    return {
      ...base, cause: "slow_start", recommendation: "fix",
      summary: `${f.container} is running and still writing logs, so it's most likely still starting (for example running migrations). Waiting longer should be enough.`,
      fix: { explanation: "Run the same check again with a 10-minute timeout.", replaceStep: { ...step, timeoutSec: 600 } },
    };
  }
  return { ...base, cause: "unknown", recommendation: f.status === "running" ? "retry" : "rollback", confidence: "low", summary: `Step failed: ${error}` };
}

const diagnosisSchema = {
  type: "object",
  properties: {
    summary: { type: "string", description: "2-3 sentences: what went wrong, grounded in the facts." },
    cause: { type: "string", enum: ["slow_start", "wrong_check", "config_needed", "crash", "image_problem", "unknown"] },
    recommendation: { type: "string", enum: ["fix", "retry", "skip", "rollback"] },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    fix: {
      type: "object",
      properties: {
        explanation: { type: "string" },
        replaceStep: stepJsonSchema,
        extraSteps: { type: "array", items: stepJsonSchema },
      },
      required: ["explanation"],
    },
  },
  required: ["summary", "cause", "recommendation", "confidence"],
};

const diagnosisZ = z.object({
  summary: z.string(),
  cause: z.enum(["slow_start", "wrong_check", "config_needed", "crash", "image_problem", "unknown"]),
  recommendation: z.enum(["fix", "retry", "skip", "rollback"]),
  confidence: z.enum(["low", "medium", "high"]),
  fix: z.object({ explanation: z.string(), replaceStep: stepZ.optional(), extraSteps: z.array(stepZ).optional() }).optional(),
});

const DIAGNOSE_SYSTEM = `You are PatchPilot's incident responder. An automated container upgrade just failed at one step. The run is PAUSED with the new version in place; the user will choose between your fix, retrying, skipping a check, or rolling back.

Use ONLY the facts given (container state, restarts, logs, listening ports, the plan). Do not invent log lines.
- If the app is still starting (running, no restarts, logs still moving, e.g. migrations), say so and propose re-running the same check with a longer timeoutSec (up to 1200).
- If a health check used the wrong port or path (compare the URL with the listening ports and the logs), propose a corrected verify_http step (URL inside the container's network: http://localhost:<port>/...).
- If the logs show the new version needs configuration (a missing env var, a renamed setting), propose an edit_compose step with envSet and a recreate, using {{answer:...}} is NOT available here: if a value is unknown, recommend "rollback" and explain what is needed.
- If it crashes or the image is broken, recommend "rollback".
Allowed fix step types: verify_http, wait_healthy, edit_compose (envSet only; never change images), recreate, pull, exec (shown verbatim; avoid if possible). Never delete data or volumes. Keep fixes minimal.`;

export interface FixValidation {
  steps: PlanStep[];
  problems: string[];
}

/** Fix steps go through the same rules as plans: typed, allow-listed, inside the stack, nothing destructive. */
export function validateFix(fix: Diagnosis["fix"], stack: ContainerInfo[], idBase: string): FixValidation {
  const problems: string[] = [];
  const out: PlanStep[] = [];
  const all = [...(fix?.extraSteps ?? []), ...(fix?.replaceStep ? [fix.replaceStep] : [])];
  all.forEach((st, i) => {
    const s: PlanStep = { ...st, id: `${idBase}${i + 1}` };
    if (!["verify_http", "wait_healthy", "edit_compose", "recreate", "pull", "exec"].includes(s.type)) return problems.push(`Fix step type ${s.type} is not allowed.`);
    for (const [re, why] of FORBIDDEN) if (re.test(executableText(s))) return problems.push(`Fix step "${s.title}" ${why}.`);
    const t = (s.container && stack.find((c) => c.name === s.container)) || (s.service && stack.find((c) => c.service === s.service));
    if (!t) return problems.push(`Fix step "${s.title}" targets something outside the stack.`);
    s.container = t.name;
    s.service = t.service;
    if (s.type === "edit_compose" && (s.image || s.volumeSwap)) return problems.push("Fixes may not change images or volumes.");
    if (s.type === "edit_compose" && !s.envSet?.length) return problems.push("edit_compose fix changes nothing.");
    if (s.type === "verify_http") {
      if (!s.url || !/^https?:\/\//.test(s.url)) return problems.push("verify_http fix needs a URL.");
      s.url = containerUrl(s.url, t) ?? s.url;
    }
    if (s.type === "exec") s.requiresApproval = true;
    if (s.timeoutSec) s.timeoutSec = Math.min(1800, Math.max(5, s.timeoutSec));
    s.verify ||= "Step completes without error.";
    s.why ||= fix?.explanation ?? "";
    out.push(s);
  });
  return { steps: out, problems };
}

/**
 * Diagnose a failed step: facts first, then a deterministic guess, then (with a key) the model's
 * diagnosis. Never throws.
 */
export async function diagnose(opts: {
  host: Host; plan: UpgradePlan; step: PlanStep | null; error: string; target: ContainerInfo; stack: ContainerInfo[];
  targets?: PlanTargetInfo[]; key?: string; model: string; helperImage?: string;
  thinking?: ThinkingLevel; meter?: UsageMeter;
  /** Ask the model even when the automatic diagnosis is confident (costs a call). */
  always?: boolean;
}): Promise<Diagnosis> {
  let facts: FailureFacts;
  try {
    facts = await gatherFacts(opts.host, opts.target, opts.helperImage);
  } catch (e) {
    facts = { container: opts.target.name, status: "unknown", restarts: 0, exposedPorts: [], listeningPorts: [], stillLogging: false, logTail: [`(could not collect facts: ${(e as Error).message})`] };
  }
  const guess = heuristicDiagnosis(opts.step, opts.error, facts);
  // A confident automatic diagnosis with a ready fix needs no AI call.
  if (!opts.key || (!opts.always && guess.confidence === "high" && (guess.fix || guess.recommendation === "rollback"))) return guess;
  try {
    const prompt = [
      `FAILED STEP: ${opts.step ? JSON.stringify(opts.step) : "final health check"}`,
      `ERROR: ${opts.error}`,
      `FACTS: ${JSON.stringify({ ...facts, logTail: undefined })}`,
      `LAST LOG LINES of ${facts.container}:\n${facts.logTail.join("\n")}`,
      `UPGRADE: ${JSON.stringify(opts.targets ?? [])}`,
      `PLAN SUMMARY: ${opts.plan.summary}`,
      `PLAN STEPS: ${opts.plan.steps.map((s) => `${s.id} ${s.type} ${s.title}`).join(" | ")}`,
      `A first automatic guess (may be wrong): ${guess.cause} / ${guess.recommendation}: ${guess.summary}`,
    ].join("\n\n");
    const { data, model } = await generateJson<unknown>({ model: opts.model, system: DIAGNOSE_SYSTEM, prompt, schema: diagnosisSchema, key: opts.key, temperature: 0.1, thinking: opts.thinking, meter: opts.meter });
    const d = diagnosisZ.parse(data);
    return { ...d, fix: d.fix as Diagnosis["fix"], facts, model };
  } catch (e) {
    log.warn("Diagnosis by the model failed; using the automatic guess", e);
    return guess;
  }
}
