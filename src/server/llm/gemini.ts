import { recordUsage } from "../db.js";
import { costUsd, usageFrom, type TokenUsage } from "./pricing.js";

const API = "https://generativelanguage.googleapis.com/v1beta";

/** Who a call is billed to, for the AI cost shown on plans and runs. */
export interface UsageMeter {
  accountId: number;
  planId?: number;
  runId?: number;
  purpose: "plan" | "review" | "revise" | "research" | "diagnosis" | "learning" | "test";
}

export type ThinkingLevel = "minimal" | "low" | "medium" | "high";

/** Record one call's tokens and list-price cost. Never throws. */
export function meterUsage(meter: UsageMeter | undefined, model: string, usage: TokenUsage) {
  if (!meter) return;
  try {
    recordUsage({ ...meter, model, ...usage, costUsd: costUsd(model, usage) });
  } catch {
    /* accounting must never break a plan or run */
  }
}

/** Defaults; the Settings page lists the models the user's key can actually use. */
export const DEFAULT_PLAN_MODEL = "gemini-3.1-pro-preview";
export const DEFAULT_FAST_MODEL = "gemini-3.8-flash";
/** Tried in order if the configured planning model is unavailable for this key. */
const PLAN_FALLBACKS = ["gemini-3.1-pro-preview", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest"];

export class GeminiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface GenerateOptions {
  model: string;
  system: string;
  prompt: string;
  schema: object;
  temperature?: number;
  key: string;
  fetchImpl?: FetchLike;
  /** Less thinking = fewer billed output tokens. Omit for the model's default. */
  thinking?: ThinkingLevel;
  meter?: UsageMeter;
}

async function call(path: string, key: string, init: RequestInit, fetchImpl: FetchLike) {
  const res = await fetchImpl(`${API}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", "x-goog-api-key": key, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(240_000),
  });
  if (!res.ok) {
    let msg = `Gemini API returned ${res.status}`;
    try {
      const b = (await res.json()) as { error?: { message?: string } };
      if (b.error?.message) msg += `: ${b.error.message}`;
    } catch {
      /* ignore */
    }
    throw new GeminiError(msg, res.status);
  }
  return res.json() as Promise<any>;
}

/** generateContent with a JSON schema; returns the parsed object. */
export async function generateJson<T>(opts: GenerateOptions): Promise<{ data: T; model: string; usage: TokenUsage }> {
  const key = opts.key;
  if (!key) throw new GeminiError("No Gemini API key configured. Add one in Settings.");
  const fetchImpl = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const body = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      responseMimeType: "application/json",
      responseJsonSchema: opts.schema,
      ...(opts.thinking ? { thinkingConfig: { thinkingLevel: opts.thinking } } : {}),
    },
  };
  const models = [opts.model, ...PLAN_FALLBACKS.filter((m) => m !== opts.model)];
  let lastErr: unknown;
  for (const model of models) {
    try {
      const out = await call(`/models/${encodeURIComponent(model)}:generateContent`, key, { method: "POST", body: JSON.stringify(body) }, fetchImpl);
      // Billed even if the answer turns out unusable, so record before parsing.
      const usage = usageFrom(out.usageMetadata);
      meterUsage(opts.meter, model, usage);
      const cand = out.candidates?.[0];
      const text: string = (cand?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? "").join("");
      if (!text) throw new GeminiError(`Empty response (finishReason=${cand?.finishReason ?? out.promptFeedback?.blockReason ?? "unknown"})`);
      try {
        return { data: JSON.parse(text) as T, model, usage };
      } catch {
        throw new GeminiError("Model returned invalid JSON");
      }
    } catch (e) {
      lastErr = e;
      // Only fall back when the model itself is unavailable; auth or quota errors won't improve.
      if (!(e instanceof GeminiError) || (e.status !== 404 && e.status !== 400)) throw e;
      if (e.status === 400 && !/model|not found|not supported/i.test(e.message)) throw e;
    }
  }
  throw lastErr;
}

/** Validate a key by listing models. Returns generative model ids. */
export async function listModels(key: string, fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<string[]> {
  const out = await call(`/models?pageSize=1000`, key, { method: "GET" }, fetchImpl);
  return ((out.models ?? []) as Array<{ name: string; supportedGenerationMethods?: string[] }>)
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((m) => /^gemini/.test(m))
    .sort();
}
