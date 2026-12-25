import Anthropic from "@anthropic-ai/sdk";

/**
 * How this claw calls Claude directly: which client, and which settings a
 * given model takes. A leaf, so agent.ts and its test share one answer.
 */

let held: { key: string; client: Anthropic } | null = null;

/**
 * The client for the key in force now. It was built once at import, so a key
 * pasted on the Keys page ("saved — working immediately") reached nothing
 * until a restart, and a replaced key went on being used.
 */
export function anthropicClient(): Anthropic {
  const key = process.env.ANTHROPIC_API_KEY?.trim() ?? "";
  if (!held || held.key !== key) held = { key, client: new Anthropic() };
  return held.client;
}

/**
 * Models from before adaptive thinking. They refuse it, and refuse `effort`
 * with it: the shipped Anthropic brain was Haiku 4.5 and was sent both.
 */
const BEFORE_ADAPTIVE = /^claude-(?:3|(?:haiku|sonnet|opus)-4(?:-[015])?(?:-\d{8})?$)/;

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeThinking {
  params: {
    thinking?: { type: "adaptive"; block_binding: { prefix_mismatch_behavior: "drop_block" } };
    output_config?: { effort: ClaudeEffort };
  };
  headers: Record<string, string>;
}

/**
 * Thinking settings for one call. Current models tie each thinking block to
 * the exact conversation before it, and this claw changes that on purpose:
 * the volatile half of the prompt is new every turn and old turns are trimmed.
 * Left unsaid, a replayed block can be refused with a 400 in the middle of a
 * conversation; drop_block has the API leave the stale ones out instead.
 */
export function thinkingFor(model: string, effort: ClaudeEffort): ClaudeThinking {
  if (BEFORE_ADAPTIVE.test(model)) return { params: {}, headers: {} };
  return {
    params: {
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort },
    },
    headers: { "anthropic-beta": "thinking-binding-controls-2026-08-01" },
  };
}
