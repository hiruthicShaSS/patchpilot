import { addMemory, listMemories } from "./db.js";
import { generateJson } from "./llm/gemini.js";
import { getApiKey, getSettings } from "./settings.js";
import { log } from "./log.js";
import { aiProfile } from "./llm/budget.js";
import type { ContainerInfo, MemoryEntry, PlanQuestion } from "./shared/types.js";

/**
 * PatchPilot's learning memory. Short, durable facts about the user's setup and preferences,
 * scoped globally, to an image repository, or to a compose project. Relevant entries are added
 * to every planning prompt; new ones are distilled from what happens (rejections, answers, runs).
 */

export const scopeFor = {
  image: (c: Pick<ContainerInfo, "repository">) => `image:${c.repository}`,
  project: (c: Pick<ContainerInfo, "project">) => (c.project ? `project:${c.project}` : null),
};

export function relevantMemories(accountId: number, c: Pick<ContainerInfo, "repository" | "project">, limit = 40): MemoryEntry[] {
  const scopes = new Set(["global", scopeFor.image(c), scopeFor.project(c)].filter(Boolean) as string[]);
  return listMemories(accountId).filter((m) => scopes.has(m.scope)).slice(0, limit);
}

/** Non-secret answers are remembered verbatim so the same question isn't asked twice. */
export function rememberAnswers(accountId: number, c: Pick<ContainerInfo, "project" | "repository">, questions: PlanQuestion[], answers: Record<string, string>) {
  if (!getSettings(accountId).learning) return;
  const existing = new Set(listMemories(accountId).map((m) => m.text));
  for (const q of questions) {
    const a = answers[q.id];
    if (!a || q.kind === "secret") continue;
    const text = `When asked "${q.prompt}"${q.envVar ? ` (${q.envVar})` : ""}, the user answered: ${a}`;
    if (!existing.has(text)) addMemory(accountId, { scope: scopeFor.project(c) ?? "global", text, source: "answer" });
  }
}

const learnSchema = {
  type: "object",
  properties: {
    memories: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["global", "image", "project"] },
          text: { type: "string", description: "One sentence, specific and reusable for future upgrade plans." },
        },
        required: ["scope", "text"],
      },
    },
  },
  required: ["memories"],
};

const LEARN_SYSTEM = `You maintain the long-term memory of PatchPilot, an assistant that upgrades self-hosted Docker containers.
From the event below, extract at most 3 durable lessons that would make FUTURE upgrade plans for this user better:
their preferences, quirks of their setup, things that broke and why, commands that worked or failed.
Rules: only facts supported by the event; no secrets, passwords, tokens or env values; nothing already in EXISTING MEMORY;
skip generic advice everyone knows. Scope "image" = about this image anywhere, "project" = about this compose stack,
"global" = about the user in general. Return an empty list if nothing is worth remembering.`;

/** Distil lessons from an event with the cheap model. Fire-and-forget; never throws. */
export async function learn(accountId: number, c: Pick<ContainerInfo, "repository" | "project" | "name">, event: string,
  ctx: { planId?: number; runId?: number; success?: boolean } = {}): Promise<void> {
  try {
    const settings = getSettings(accountId);
    const key = getApiKey(accountId)?.key;
    if (!settings.learning || !key) return;
    const profile = aiProfile(settings);
    // Routine successes rarely teach anything new; failures, rejections and fixes always do.
    if (ctx.success && !profile.learnFromSuccess) return;
    const existing = relevantMemories(accountId, c, 60).map((m) => `- (${m.scope}) ${m.text}`).join("\n") || "(none)";
    const prompt = `CONTAINER: ${c.name} (image ${c.repository}, project ${c.project ?? "none"})\n\nEVENT:\n${event.slice(0, 12000)}\n\nEXISTING MEMORY:\n${existing}`;
    const { data } = await generateJson<{ memories: Array<{ scope: string; text: string }> }>({
      ...profile.learning, system: LEARN_SYSTEM, prompt, schema: learnSchema, key, temperature: 0.1,
      meter: { accountId, planId: ctx.planId, runId: ctx.runId, purpose: "learning" },
    });
    for (const m of data.memories ?? []) {
      const scope = m.scope === "image" ? scopeFor.image(c) : m.scope === "project" ? scopeFor.project(c) ?? "global" : "global";
      if (m.text?.trim()) addMemory(accountId, { scope, text: m.text.trim(), source: "learned" });
    }
  } catch (e) {
    log.warn("Learning from event failed", e);
  }
}
