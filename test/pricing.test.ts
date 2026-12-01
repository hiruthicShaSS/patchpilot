import { describe, expect, it } from "vitest";
import { costUsd, priceFor, usageFrom } from "../src/server/llm/pricing.js";
import { aiProfile } from "../src/server/llm/budget.js";

const u = (p: number, o: number, t = 0, c = 0, q = 0) => ({ promptTokens: p, outputTokens: o, thinkingTokens: t, cachedTokens: c, searchQueries: q });

describe("pricing", () => {
  it("bills thinking as output and cached input at the cached rate", () => {
    // 3.1 Pro: $2 in, $12 out, $0.20 cached per 1M.
    expect(costUsd("gemini-3.1-pro-preview", u(10_000, 1_000, 2_000))).toBeCloseTo(0.02 + 0.036, 6);
    expect(costUsd("gemini-3.1-pro-preview", u(10_000, 0, 0, 8_000))).toBeCloseTo(2_000 * 2e-6 + 8_000 * 0.2e-6, 9);
  });
  it("uses long-prompt rates above 200k tokens", () => {
    expect(costUsd("gemini-3.1-pro-preview", u(300_000, 0))).toBeCloseTo(1.2, 6);
  });
  it("applies announced price changes by date", () => {
    expect(costUsd("gemini-3.8-flash", u(1_000_000, 0), new Date("2026-12-15"))).toBeCloseTo(0.75, 6);
    expect(costUsd("gemini-3.8-flash", u(1_000_000, 0), new Date("2027-01-02"))).toBeCloseTo(1.5, 6);
  });
  it("counts web searches and handles unknown models", () => {
    expect(costUsd("gemini-3.8-flash", u(0, 0, 0, 0, 3), new Date("2026-12-15"))).toBeCloseTo(0.042, 6);
    expect(costUsd("some-other-model", u(1000, 1000))).toBeNull();
    expect(priceFor("gemini-3.8-flash-001")).not.toBeNull();
  });
  it("reads Gemini usageMetadata", () => {
    expect(usageFrom({ promptTokenCount: 8, candidatesTokenCount: 1, thoughtsTokenCount: 84, cachedContentTokenCount: 4 }, 2))
      .toEqual({ promptTokens: 8, cachedTokens: 4, outputTokens: 1, thinkingTokens: 84, searchQueries: 2 });
  });
});

describe("AI cost modes", () => {
  const s = { planModel: "gemini-3.1-pro-preview", fastModel: "gemini-3.8-flash" };
  it("economy uses the fast model with little thinking and skips optional calls", () => {
    const p = aiProfile({ ...s, aiMode: "economy" });
    expect(p.plan).toEqual({ model: "gemini-3.8-flash", thinking: "low" });
    expect(p.reviewWhen).toBe("risky");
    expect(p.webSearch).toBe("none-found");
    expect(p.learnFromSuccess).toBe(false);
  });
  it("balanced plans with Pro at medium thinking and reviews risky plans with the fast model", () => {
    const p = aiProfile({ ...s, aiMode: "balanced" });
    expect(p.plan).toEqual({ model: "gemini-3.1-pro-preview", thinking: "medium" });
    expect(p.review.model).toBe("gemini-3.8-flash");
  });
  it("thorough reviews everything with Pro", () => {
    const p = aiProfile({ ...s, aiMode: "thorough" });
    expect(p.reviewWhen).toBe("always");
    expect(p.review.model).toBe("gemini-3.1-pro-preview");
  });
});
