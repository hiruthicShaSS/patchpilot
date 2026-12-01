import type { Settings } from "../settings.js";
import type { ThinkingLevel } from "./gemini.js";

/**
 * How much AI each job gets. Thinking tokens are billed as output (the expensive side), and an
 * extra review or web search is a whole extra call, so these knobs decide most of the cost.
 */
export type AiMode = "economy" | "balanced" | "thorough";

export interface Job {
  model: string;
  thinking?: ThinkingLevel;
}

export interface AiProfile {
  plan: Job;
  review: Job;
  /** "always", or only when the plan is risky (stateful, major, exec, breaking changes). */
  reviewWhen: "always" | "risky";
  /** Revise after review on these severities (more = more calls). */
  reviseOn: Array<"high" | "medium">;
  /** Web search for official notes: always, only when release notes are thin, or only when there are none. */
  webSearch: "always" | "thin" | "none-found";
  diagnosis: Job;
  /** Ask the model to diagnose even when the automatic diagnosis is confident. */
  diagnoseAlways: boolean;
  learning: Job;
  /** Learn from successful runs too (failures, rejections and rollbacks always teach). */
  learnFromSuccess: boolean;
}

export function aiProfile(s: Pick<Settings, "aiMode" | "planModel" | "fastModel">): AiProfile {
  const fast = s.fastModel;
  switch (s.aiMode) {
    case "economy":
      return {
        plan: { model: fast, thinking: "low" },
        review: { model: fast, thinking: "low" },
        reviewWhen: "risky",
        reviseOn: ["high"],
        webSearch: "none-found",
        diagnosis: { model: fast, thinking: "low" },
        diagnoseAlways: false,
        learning: { model: fast, thinking: "low" },
        learnFromSuccess: false,
      };
    case "thorough":
      return {
        plan: { model: s.planModel, thinking: "high" },
        review: { model: s.planModel, thinking: "high" },
        reviewWhen: "always",
        reviseOn: ["high", "medium"],
        webSearch: "always",
        diagnosis: { model: s.planModel, thinking: "medium" },
        diagnoseAlways: true,
        learning: { model: fast, thinking: "low" },
        learnFromSuccess: true,
      };
    default:
      return {
        plan: { model: s.planModel, thinking: "medium" },
        review: { model: fast, thinking: "medium" },
        reviewWhen: "risky",
        reviseOn: ["high"],
        webSearch: "thin",
        diagnosis: { model: fast, thinking: "low" },
        diagnoseAlways: false,
        learning: { model: fast, thinking: "low" },
        learnFromSuccess: false,
      };
  }
}
