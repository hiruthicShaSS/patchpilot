/**
 * Gemini list prices (USD per 1M tokens, Standard paid tier), from Google's pricing page.
 * Thinking tokens are billed as output. Free-tier usage costs nothing, so these are upper bounds:
 * your Google bill is authoritative.
 */
export const PRICING_SOURCE = { url: "https://ai.google.dev/gemini-api/docs/pricing", checked: "2026-12-01" };

interface Price {
  input: number;
  output: number;
  cached: number;
  /** Prompts above this many tokens are billed at the `long` rates. */
  longAbove?: number;
  long?: { input: number; output: number; cached: number };
  /** Starting a date, a new price applies (published in advance on the pricing page). */
  from?: { date: string; input: number; output: number; cached: number };
}

const PRICES: Record<string, Price> = {
  "gemini-3.1-pro-preview": { input: 2.0, output: 12.0, cached: 0.2, longAbove: 200_000, long: { input: 4.0, output: 18.0, cached: 0.4 } },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cached: 0.075, from: { date: "2027-01-01", input: 1.5, output: 7.5, cached: 0.15 } },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cached: 0.03 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cached: 0.075 },
  "gemini-4-carbon": { input: 4.0, output: 20.0, cached: 0.2 },
  "gemini-4-argon": { input: 4.0, output: 20.0, cached: 0.2 },
  "gemini-4-neon": { input: 3.0, output: 15.0, cached: 0.15 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cached: 0.125, longAbove: 200_000, long: { input: 2.5, output: 15.0, cached: 0.25 } },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cached: 0.03 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cached: 0.01 },
};

/** Grounding with Google Search: 5,000 free queries/month (shared), then $14 per 1,000. */
export const SEARCH_QUERY_USD = 14 / 1000;
export const SEARCH_FREE_PER_MONTH = 5000;

export interface TokenUsage {
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  searchQueries: number;
}

export function priceFor(model: string): Price | null {
  if (PRICES[model]) return PRICES[model]!;
  // Versioned names ("gemini-3.8-flash-001", "-latest") fall back to their family.
  const key = Object.keys(PRICES).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
  return key ? PRICES[key]! : null;
}

/** Cost in USD of one call. Returns null when the model's price is unknown. */
export function costUsd(model: string, u: TokenUsage, at = new Date()): number | null {
  const p0 = priceFor(model);
  if (!p0) return null;
  let p: { input: number; output: number; cached: number } = p0;
  if (p0.from && at.toISOString().slice(0, 10) >= p0.from.date) p = p0.from;
  if (p0.longAbove && p0.long && u.promptTokens > p0.longAbove) p = p0.long;
  const uncached = Math.max(0, u.promptTokens - u.cachedTokens);
  return (uncached * p.input + u.cachedTokens * p.cached + (u.outputTokens + u.thinkingTokens) * p.output) / 1_000_000 + u.searchQueries * SEARCH_QUERY_USD;
}

/** Read Gemini's usageMetadata into our shape. */
export function usageFrom(meta: any, searchQueries = 0): TokenUsage {
  return {
    promptTokens: Number(meta?.promptTokenCount ?? 0) + Number(meta?.toolUsePromptTokenCount ?? 0),
    cachedTokens: Number(meta?.cachedContentTokenCount ?? 0),
    outputTokens: Number(meta?.candidatesTokenCount ?? 0),
    thinkingTokens: Number(meta?.thoughtsTokenCount ?? 0),
    searchQueries,
  };
}
