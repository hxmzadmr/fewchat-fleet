// The one place FewChat talks to a model: any OpenAI-compatible /chat/completions API. The intended setup is
// OpenCodex (an OpenAI-compatible proxy in front of a ChatGPT / Codex subscription, so replies cost no per-token
// money); api.openai.com or any other compatible provider works the same way by changing OPENAI_BASE_URL.
//
// Which prompt, knowledge, model and endpoint an account answers with is its AI profile: env.AI_PROFILE when the
// fleet set one for this account (REGISTRY_DB ai_profiles, edited in the browser at /fleet/templates), otherwise the
// single-install src/prompt.ts / src/knowledge.ts and the OPENAI_MODEL / OPENAI_BASE_URL vars.
//
// The Worker runs on Cloudflare's edge, so the base URL must be reachable from the public internet: 127.0.0.1 and
// tailnet-only addresses (100.x, *.ts.net without Funnel) only work under `wrangler dev` on the same machine.
// docs/FLEET.md "AI through OpenCodex" has the two ways to expose it (Cloudflare Tunnel, Tailscale Funnel).

import { KNOWLEDGE } from "./knowledge";
import { SYSTEM_PROMPT } from "./prompt";

export interface AiProfile {
  id?: number;
  name?: string;
  prompt_text: string;
  knowledge_text: string;
  model: string;
  base_url: string;
}

export interface AiEnv {
  OPENAI_API_KEY?: string; // OpenCodex's API key (X-OpenCodex-API-Key / Bearer), or an OpenAI key
  OPENAI_BASE_URL?: string; // e.g. https://opencodex.example.com/v1 ; empty = api.openai.com
  OPENAI_MODEL?: string; // e.g. gpt-6-luna--fast on OpenCodex, gpt-4o-mini on OpenAI
  OPENAI_TRANSCRIBE?: string; // "true": voice notes go to <base>/audio/transcriptions first (OpenAI has it; OpenCodex doesn't)
  AI_PROFILE?: Partial<AiProfile> | null;
}

export const OPENAI_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-4o-mini"; // api.openai.com
export const OPENCODEX_MODEL = "gpt-6-luna--fast"; // any other base URL (OpenCodex: GET <base>/models lists them)

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export interface ChatResponse {
  id?: string;
  model: string;
  choices: { index?: number; message: { role?: string; content: string | null; refusal?: string | null }; finish_reason: string | null }[];
  usage?: ChatUsage;
}

const filled = (s: string | null | undefined): s is string => typeof s === "string" && s.trim().length > 0;

export function aiProfile(env: AiEnv): AiProfile {
  const p = env.AI_PROFILE ?? {};
  const base = filled(p.base_url) ? p.base_url : filled(env.OPENAI_BASE_URL) ? env.OPENAI_BASE_URL : OPENAI_URL;
  return {
    ...(p.id !== undefined ? { id: p.id } : {}),
    ...(p.name !== undefined ? { name: p.name } : {}),
    prompt_text: filled(p.prompt_text) ? p.prompt_text : SYSTEM_PROMPT,
    knowledge_text: filled(p.knowledge_text) ? p.knowledge_text : KNOWLEDGE,
    model: filled(p.model) ? p.model.trim() : filled(env.OPENAI_MODEL) ? env.OPENAI_MODEL.trim() : isOpenAI(base) ? DEFAULT_MODEL : OPENCODEX_MODEL,
    base_url: base.trim().replace(/\/+$/, ""),
  };
}

// api.openai.com itself (needs a key). Anything else is a proxy / other provider, which may run without one (a
// local OpenCodex under `wrangler dev`).
export const isOpenAI = (baseUrl: string) => /^https:\/\/api\.openai\.com(\/|$)/.test(baseUrl);
// Something to call: a key, or a proxy that was pointed at explicitly.
export const aiConfigured = (env: AiEnv) => Boolean(env.OPENAI_API_KEY?.trim()) || !isOpenAI(aiProfile(env).base_url);

// OpenAI wants Bearer; OpenCodex takes Bearer or its own X-OpenCodex-API-Key. Proxies get both, so whichever the
// proxy checks is there.
function authHeaders(env: AiEnv, baseUrl: string): Record<string, string> {
  const key = env.OPENAI_API_KEY?.trim();
  if (!key) return {};
  return isOpenAI(baseUrl) ? { Authorization: `Bearer ${key}` } : { Authorization: `Bearer ${key}`, "X-OpenCodex-API-Key": key };
}

async function failure(res: Response): Promise<Error> {
  const body = await res.text().catch(() => "");
  return new Error(`ai ${res.status}: ${body.slice(0, 300)}`);
}

// A model call can hang on a cold proxy: give up well inside a queue job's budget, the caller retries on the next pass.
const CHAT_TIMEOUT_MS = 90_000;

const AI_USER_AGENT = "fewchat-fleet/1.0";

export async function chat(env: AiEnv, body: Record<string, unknown>): Promise<ChatResponse> {
  const base = aiProfile(env).base_url;
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { ...authHeaders(env, base), "Content-Type": "application/json", "User-Agent": AI_USER_AGENT },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  });
  if (!res.ok) throw await failure(res);
  const out = (await res.json()) as ChatResponse & { error?: { message?: string } };
  // Some proxies answer 200 with an error body when the upstream stream breaks.
  if (out.error || !Array.isArray(out.choices)) throw new Error(`ai: ${out.error?.message ?? "no choices in the answer"}`);
  return out;
}

// Speech to text through the provider (OpenAI Whisper). Only when OPENAI_TRANSCRIBE = "true": OpenCodex has no audio
// endpoint, and Workers AI (Deepgram / Whisper, src/media.ts) already transcribes on Cloudflare. Throws so the caller
// falls back to Workers AI.
export const canTranscribe = (env: AiEnv) => env.OPENAI_TRANSCRIBE === "true";
export async function transcribe(env: AiEnv, file: Blob, filename = "audio.mp4"): Promise<string> {
  const base = aiProfile(env).base_url;
  const form = new FormData();
  form.append("model", "whisper-1");
  form.append("file", file, filename);
  const res = await fetch(`${base}/audio/transcriptions`, { method: "POST", headers: { ...authHeaders(env, base), "User-Agent": AI_USER_AGENT }, body: form, signal: AbortSignal.timeout(CHAT_TIMEOUT_MS) });
  if (!res.ok) throw await failure(res);
  const out = (await res.json()) as { text?: string };
  return (out.text ?? "").trim();
}

// The reply's text, "" when there's none.
export const replyText = (r: ChatResponse): string => r.choices?.[0]?.message?.content ?? "";
export const refused = (r: ChatResponse): boolean => filled(r.choices?.[0]?.message?.refusal);

// Structured output in the shape every compatible API takes (OpenAI, OpenCodex: checked 2026-12-01).
export const jsonSchema = (name: string, schema: Record<string, unknown>) => ({ type: "json_schema", json_schema: { name, strict: true, schema } });
