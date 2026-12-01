// Fleet tenancy: one Worker, a central REGISTRY_DB, and one untouched FewChat database per account (DB_01 ... DB_30).
// Every per-account request, webhook entry, queue job and cron batch is resolved to an account here and handed to
// FewChat's own code with an Env scoped to that account: { ...env, DB: <its D1>, META_*: <its Meta app>, AI_PROFILE,
// ACCOUNT }. Nothing below the router knows there's more than one account.
//
// Without a REGISTRY_DB binding the Worker is a plain single-account FewChat, exactly as upstream.

import { runTenant, type TenantContext } from "./context";
import { decryptSecret } from "./crypto";
import type { AiProfile } from "./ai";
import type { Env, SendJob } from "./setter";

export interface Account {
  slug: string;
  handle: string;
  ig_user_id: string | null;
  db_binding: string;
  meta_app_id: string;
  link_url: string | null;
  ai_profile_id: number | null;
  status: "active" | "paused";
  ai_enabled: number;
  unread_count: number;
  rate_limited_until: number;
  last_error: string | null;
  last_error_at: number | null;
  token_ok: number;
  last_webhook_at: number | null;
  last_cron_at: number | null;
  sort: number;
  created_at: number;
}

export interface MetaApp {
  id: string;
  name: string;
  app_id: string;
  app_secret_enc: string;
  verify_token: string;
  login_config_id: string | null;
  created_at: number;
}

// A queue job in a fleet says which account it's for; the consumer resolves that account's database before sending.
export interface FleetJob {
  accountSlug: string;
  job: SendJob;
}

export const fleetEnabled = (env: Pick<Env, "REGISTRY_DB">): env is Env & { REGISTRY_DB: D1Database } => Boolean(env.REGISTRY_DB);
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export async function listAccounts(env: Env, opts: { activeOnly?: boolean } = {}): Promise<Account[]> {
  if (!env.REGISTRY_DB) return [];
  const { results } = await env.REGISTRY_DB.prepare(`SELECT * FROM accounts ${opts.activeOnly ? "WHERE status = 'active'" : ""} ORDER BY sort, slug`).all<Account>();
  return results;
}

export async function getAccount(env: Env, slug: string): Promise<Account | null> {
  if (!env.REGISTRY_DB || !SLUG_RE.test(slug)) return null;
  return env.REGISTRY_DB.prepare(`SELECT * FROM accounts WHERE slug = ?1`).bind(slug).first<Account>();
}

export async function accountByIg(env: Env, igUserId: string): Promise<Account | null> {
  if (!env.REGISTRY_DB) return null;
  return env.REGISTRY_DB.prepare(`SELECT * FROM accounts WHERE ig_user_id = ?1`).bind(igUserId).first<Account>();
}

export async function getMetaApp(env: Env, id: string): Promise<MetaApp | null> {
  if (!env.REGISTRY_DB) return null;
  return env.REGISTRY_DB.prepare(`SELECT * FROM meta_apps WHERE id = ?1`).bind(id).first<MetaApp>();
}

export async function getAiProfile(env: Env, id: number | null): Promise<AiProfile | null> {
  if (!env.REGISTRY_DB || id == null) return null;
  return env.REGISTRY_DB.prepare(`SELECT id, name, prompt_text, knowledge_text, model, base_url FROM ai_profiles WHERE id = ?1`).bind(id).first<AiProfile>();
}

// Decrypted app secrets, for the isolate's life (a minute): every webhook needs one, and AES-GCM per webhook is waste.
const secrets = new Map<string, { secret: string; at: number }>();
export async function appSecret(env: Env, app: MetaApp): Promise<string> {
  const hit = secrets.get(app.id);
  if (hit && Date.now() - hit.at < 60_000) return hit.secret;
  const secret = await decryptSecret(env.FLEET_KEY ?? "", app.app_secret_enc);
  secrets.set(app.id, { secret, at: Date.now() });
  return secret;
}

export function accountDb(env: Env, account: Account): D1Database {
  const db = (env as unknown as Record<string, unknown>)[account.db_binding] as D1Database | undefined;
  if (!db || typeof (db as D1Database).prepare !== "function") {
    throw new Error(`account ${account.slug}: no D1 binding named ${account.db_binding} in wrangler.jsonc (run scripts/add-account.mjs)`);
  }
  return db;
}

// The Env FewChat's own code sees for this account. Per-account Meta credentials and the AI profile come from the
// registry (a Worker has room for 128 vars/secrets, so 30 accounts' secrets can't live there). The queue producer is
// wrapped so jobs carry the account; the "move between logins" vars are a single-install feature and are dropped.
export async function scopedEnv(env: Env, account: Account): Promise<Env> {
  const [app, profile] = await Promise.all([getMetaApp(env, account.meta_app_id), getAiProfile(env, account.ai_profile_id)]);
  if (!app) throw new Error(`account ${account.slug}: meta app ${account.meta_app_id} is not in the registry`);
  const queue = env.SEND_QUEUE;
  return {
    ...env,
    DB: accountDb(env, account),
    META_IG_APP_ID: app.app_id,
    META_APP_SECRET: await appSecret(env, app),
    META_VERIFY_TOKEN: app.verify_token,
    META_LOGIN_CONFIG_ID: app.login_config_id ?? "",
    META_UNIFIED_APP_ID: undefined,
    META_UNIFIED_APP_SECRET: undefined,
    SKOOL_LINK: account.link_url || env.SKOOL_LINK,
    AI_PROFILE: profile,
    ACCOUNT: account,
    SEND_QUEUE: queue ? ({ send: (job: SendJob) => queue.send({ accountSlug: account.slug, job } as unknown as SendJob) } as unknown as Queue<SendJob>) : undefined,
  };
}

export const baseOf = (slug: string) => `/a/${slug}`;

export function contextFor(env: Env, account: Account): TenantContext {
  return { slug: account.slug, handle: account.handle, base: baseOf(account.slug), registry: env.REGISTRY_DB ?? null, live: env.LIVE };
}

// Runs fn as this account: its scoped Env, and the request context every module below reads (src/context.ts).
export async function withAccount<T>(env: Env, account: Account, fn: (e: Env) => Promise<T>): Promise<T> {
  const ctx = contextFor(env, account);
  return runTenant(ctx, async () => fn(await scopedEnv(env, account)));
}

// The cron works through the accounts a few per minute (FLEET_CRON_BATCH, default 5), round-robin from a cursor kept
// in the registry, so 30 accounts never run in one invocation (6 simultaneous connections, CPU) and each still gets
// its missed-DM sync, delayed flow steps and token / Page checks every few minutes. Live chats don't wait on this: the
// webhook fast path answers them.
export async function nextBatch(env: Env, size: number): Promise<Account[]> {
  const r = env.REGISTRY_DB;
  if (!r) return [];
  const all = await listAccounts(env, { activeOnly: true });
  if (all.length <= size) return all;
  const cur = Number((await r.prepare(`SELECT value FROM fleet_settings WHERE key = 'cron_cursor'`).first<{ value: string }>())?.value ?? 0) || 0;
  const start = cur % all.length;
  const batch = Array.from({ length: size }, (_, i) => all[(start + i) % all.length]);
  await r
    .prepare(`INSERT INTO fleet_settings (key, value) VALUES ('cron_cursor', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
    .bind(String((start + size) % all.length))
    .run();
  return batch;
}

// What a webhook payload is about: entry[].id is the receiving Instagram account. One payload can carry several
// entries (and, in principle, several accounts on the same Meta app): each account gets only its own entries.
export function splitByAccount(payload: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const p = payload as { object?: string; entry?: { id?: string | number }[] };
  if (!p || !Array.isArray(p.entry)) return out;
  for (const entry of p.entry) {
    const id = entry?.id == null ? "" : String(entry.id);
    if (!id) continue;
    const cur = (out.get(id) as { object?: string; entry: unknown[] } | undefined) ?? { object: p.object, entry: [] };
    cur.entry.push(entry);
    out.set(id, cur);
  }
  return out;
}

// Health for the sidebar dot: red = token / webhook / recent errors, yellow = Meta rate-limit hold, green = OK.
export type Health = "ok" | "held" | "error" | "paused";
export function healthOf(a: Account, now = Date.now()): Health {
  if (a.status !== "active") return "paused";
  if (!a.token_ok || !a.ig_user_id) return "error";
  if (a.last_error_at && now - a.last_error_at < 60 * 60_000) return "error";
  if (a.rate_limited_until > now) return "held";
  return "ok";
}
