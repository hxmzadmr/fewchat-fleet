import { z } from "zod";
import { aiProfile, chat, refused, replyText, type AiEnv } from "./ai";
import type { Message } from "./db";
import type { Meter } from "./usage";
import { capAddress, leanedOn } from "./voice";

export const STAGES = ["opener", "lead", "qualify", "pitch", "link_sent", "joined", "closed"] as const;

export const Decision = z.object({
  action: z.enum(["reply", "stop", "react", "handoff", "flag"]),
  bubbles: z.array(z.string()),
  stage: z.enum(STAGES),
  note: z.string(),
});
export type Decision = z.infer<typeof Decision>;

const DECISION_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["reply", "stop", "react", "handoff", "flag"] },
    bubbles: { type: "array", items: { type: "string" } },
    stage: { type: "string", enum: [...STAGES] },
    note: { type: "string" },
  },
  required: ["action", "bubbles", "stage", "note"],
  additionalProperties: false,
};

// Asked instead of "Write your next move" when the bot spoke last and the lead went quiet.
export const FOLLOW_UP_ASK =
  "They haven't answered your last message in a few hours. Bump it with ONE tiny bubble, like \"?\" or \"yo did u see my last msg ^\" or \"u still around?\". Nothing else: no new question, no recap, never refer to what you asked (no \"no rush on that\"). Don't reuse a bump you already sent in this thread. If a nudge would be pushy or pointless, return action \"stop\" with no bubbles.";

export function renderTranscript(name: string | null, history: Message[], ask = "Write your next move.", customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = []): string {
  const lines = history.map((m) => `${m.role === "lead" ? "THEM" : "YOU"}: ${m.text}`);
  const guide = magnet ? `\nLead magnet: they asked for "${magnet}" ({{GUIDE_LINK}} sends its link)` : "";
  const catalog = free.length ? `\n\nFree stuff you can send when they ask for it:\n${free.map((m) => `- ${m.name}: {{GUIDE_LINK:${m.id}}}`).join("\n")}` : "";
  const worn = leanedOn(history);
  const skip = worn.length ? `\nWords you've leaned on lately (don't use them in this reply): ${worn.join(", ")}` : "";
  return `Lead: ${name || "unknown"}${customer ? `\nCustomer: ${customer}` : ""}${guide}${catalog}\n\nConversation so far (oldest first):\n${lines.join("\n")}\n${skip}\n${ask}`;
}

// Bubbles must never carry a raw URL or em dash; the link only goes out via the placeholder.
export function cleanBubbles(bubbles: string[]): string[] {
  return bubbles
    .map((b) => b.replace(/—/g, ",").replace(/\s+,/g, ",").trim())
    .filter((b) => b.length > 0)
    .slice(0, 4);
}

// The prompt and knowledge go first and stay identical between calls, so OpenAI's automatic prompt caching reuses them.
export async function decide(env: AiEnv, name: string | null, history: Message[], ask?: string, customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = [], live = "", log?: Meter): Promise<Decision> {
  const profile = aiProfile(env);
  const response = await chat(env, {
    model: profile.model,
    max_completion_tokens: 2000,
    response_format: { type: "json_schema", json_schema: { name: "decision", strict: true, schema: DECISION_SCHEMA } },
    messages: [
      { role: "system", content: profile.prompt_text },
      { role: "system", content: profile.knowledge_text },
      ...(live ? [{ role: "system", content: live }] : []),
      { role: "user", content: renderTranscript(name, history, ask, customer, magnet, free) },
    ],
  });
  await log?.(response);
  if (refused(response)) {
    return { action: "handoff", bubbles: [], stage: "lead", note: "model declined to answer this thread" };
  }
  const decision = Decision.parse(JSON.parse(replyText(response)));
  return { ...decision, bubbles: capAddress(cleanBubbles(decision.bubbles), history) };
}
