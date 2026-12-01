// What every model call cost, so spend is one D1 query instead of a trip to the provider's dashboard (table ai_usage).
// OpenAI reports cached prompt tokens inside prompt_tokens; they're stored apart: input_tokens = uncached prompt,
// cache_read_tokens = cached prompt, cache_write_tokens = 0 (OpenAI doesn't bill cache writes).

import { noteSpend } from "./fleet_log";

// $ per million tokens: input, output, cached input.
const PRICES: Record<string, [number, number, number]> = {
  "gpt-4o-mini": [0.15, 0.6, 0.075],
  "gpt-4o": [2.5, 10, 1.25],
  "gpt-4.1": [2, 8, 0.5],
  "gpt-4.1-mini": [0.4, 1.6, 0.1],
  "gpt-4.1-nano": [0.1, 0.4, 0.025],
  "gpt-5": [1.25, 10, 0.125],
  "gpt-5-mini": [0.25, 2, 0.025],
  "gpt-5-nano": [0.05, 0.4, 0.005],
};
// Anything else (OpenCodex's subscription models, other providers): tokens are still counted, the money is 0, since
// a ChatGPT / Codex subscription doesn't bill per token.
const UNPRICED: [number, number, number] = [0, 0, 0];
const BY_LENGTH = Object.keys(PRICES).sort((a, b) => b.length - a.length);

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

// A dated snapshot ("gpt-4o-mini-2024-07-18") prices as its family. Only exact names and dated snapshots match, so
// OpenCodex's "gpt-5.6-luna" isn't mistaken for OpenAI's "gpt-5".
export function priceOf(model: string): [number, number, number] {
  const m = model.toLowerCase().trim();
  const hit = BY_LENGTH.find((k) => m === k || m.startsWith(`${k}-20`));
  return hit ? PRICES[hit] : UNPRICED;
}

export function split(u: Usage = {}): { input: number; output: number; cached: number } {
  const prompt = u.prompt_tokens ?? 0;
  const cached = Math.min(u.prompt_tokens_details?.cached_tokens ?? 0, prompt);
  return { input: prompt - cached, output: u.completion_tokens ?? 0, cached };
}

// Tokens × $/MTok = millionths of a dollar.
export function costMicros(model: string, u: Usage = {}): number {
  const [inp, out, read] = priceOf(model);
  const { input, output, cached } = split(u);
  return Math.round(input * inp + output * out + cached * read);
}

export type Meter = (r: { model: string; usage?: Usage }) => Promise<void>;

// kind: reply | follow_up | learn | image | voice. A failed insert never costs the lead their reply.
export const meter =
  (d1: D1Database, kind: string, lead: string | null = null): Meter =>
  async ({ model, usage }) => {
    const { input, output, cached } = split(usage);
    await d1
      .prepare(
        `INSERT INTO ai_usage (created_at, kind, subscriber_id, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_micros)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .bind(Date.now(), kind, lead, model, input, output, 0, cached, costMicros(model, usage))
      .run()
      .catch((e) => console.error("ai_usage insert:", e));
    await noteSpend(costMicros(model, usage), input + output + cached); // the Fleet Overview's AI Spend
  };
