// What the AI needs before it can answer anyone: a finished script (the account's AI profile) and a model to call
// (OpenCodex / any OpenAI-compatible proxy at OPENAI_BASE_URL, or api.openai.com with OPENAI_API_KEY). Everything
// else (the automations, the Inbox, Contacts, the numbers) runs without either, so a fresh install can go live with
// the AI's script still a template. Until both are there the AI can't be switched on and never drafts.

import { aiConfigured, aiProfile, type AiEnv } from "./ai";

const TEMPLATE = /<<FILL/; // a blank left in the script or the product facts

// Why the AI can't run yet, in the console's words; null when it can.
export function aiBlocker(env: AiEnv, script?: string): string | null {
  if (script === undefined) {
    const p = aiProfile(env);
    script = p.prompt_text + p.knowledge_text;
  }
  if (TEMPLATE.test(script) || !script.trim()) {
    return "The AI's script isn't written yet. Write the AI profile in Fleet → Master Flows & Prompts (or, on a single install, fill in the blanks in src/prompt.ts and src/knowledge.ts and deploy again).";
  }
  if (!aiConfigured(env)) {
    return "The AI needs a model to call. Point OPENAI_BASE_URL at your OpenCodex proxy (and add its key as the OPENAI_API_KEY secret), or add an OpenAI API key as OPENAI_API_KEY, then reload this page.";
  }
  return null;
}
