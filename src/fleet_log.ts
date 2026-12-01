// The fleet's mirror: every account writes small summaries of what it does into REGISTRY_DB as it happens, so the
// fleet-wide pages (Unified Inbox, Live Activity, Fleet Overview, the sidebar) are one query on one database instead
// of a fan-out to every account's own D1 (a Worker invocation gets 6 simultaneous connections).
//
// Every function here is a no-op outside a tenant (a single-account install, the tests) and never throws: a registry
// hiccup must never cost a lead their DM. The account's own database stays the source of truth; this is a view.
//
// No imports from the rest of src/ except context.ts: meta.ts imports this.

import { tenant, type SendSource, type TenantContext } from "./context";

export type EventKind = "comment" | "dm_in" | "dm_out" | "public_reply" | "handoff" | "error" | "rate_limit";

const day = (now: number) => new Date(now).toISOString().slice(0, 10);
const clip = (s: string | null | undefined, n = 1000) => (s == null ? null : s.length > n ? `${s.slice(0, n - 1)}…` : s);
const quiet = (p: Promise<unknown>) => p.catch((e) => console.error("fleet log:", e));

type Ctx = Pick<TenantContext, "slug" | "registry" | "live">;

// The fleet room of LiveHub: open fleet pages (inbox, activity) refresh when anything in any account changes.
export async function pingFleet(ctx: Ctx | null = tenant(), what = ""): Promise<void> {
  if (!ctx?.live) return;
  await ctx.live
    .get(ctx.live.idFromName("fleet"))
    .fetch("https://live/ping", { method: "POST", body: `${ctx.slug}:${what}` })
    .catch(() => {});
}

function insertEvent(r: D1Database, slug: string, kind: EventKind, e: Partial<FleetEventFields>, now: number): D1PreparedStatement {
  return r
    .prepare(
      `INSERT INTO fleet_events (account_slug, kind, source, subscriber_id, actor_username, trigger_keyword, body, status, error, ref, created_at)
       VALUES (?1, ?2, ?3, ?4, COALESCE(?5, (SELECT username FROM fleet_threads WHERE account_slug = ?1 AND subscriber_id = ?4)), ?6, ?7, ?8, ?9, ?10, ?11)`,
    )
    .bind(slug, kind, e.source ?? null, e.subscriber_id ?? null, e.actor_username ?? null, e.trigger_keyword ?? null, clip(e.body), e.status ?? null, clip(e.error, 500), e.ref ?? null, now);
}

const bump = (r: D1Database, slug: string, col: "comments_matched" | "dms_sent" | "replies_received" | "link_clicks" | "send_errors", now: number, by = 1) =>
  r
    .prepare(`INSERT INTO fleet_daily (account_slug, day, ${col}) VALUES (?1, ?2, ?3) ON CONFLICT (account_slug, day) DO UPDATE SET ${col} = ${col} + excluded.${col}`)
    .bind(slug, day(now), by);

export interface FleetEventFields {
  source: string | null;
  subscriber_id: string | null;
  actor_username: string | null;
  trigger_keyword: string | null;
  body: string | null;
  status: string | null;
  error: string | null;
  ref: string | null;
}

// Any event, for any account (also used by the authenticated ingest endpoint for outside tools).
export async function writeEvent(ctx: Ctx | null, kind: EventKind, e: Partial<FleetEventFields>, now = Date.now()): Promise<void> {
  if (!ctx?.registry) return;
  await quiet(insertEvent(ctx.registry, ctx.slug, kind, e, now).run());
  await pingFleet(ctx, kind);
}
export const noteEvent = (kind: EventKind, e: Partial<FleetEventFields>, now = Date.now()) => writeEvent(tenant(), kind, e, now);

// A DM the lead sent (or one an outside tool reports). Opens / bumps the Unified Inbox thread.
export async function writeInbound(ctx: Ctx | null, m: { subscriber_id: string; username: string | null; text: string; at?: number; source?: string }, now = Date.now()): Promise<void> {
  const r = ctx?.registry;
  if (!ctx || !r) return;
  const at = m.at ?? now;
  await quiet(
    r.batch([
      r
        .prepare(
          `INSERT INTO fleet_threads (account_slug, subscriber_id, username, last_message, last_role, unread, last_inbound_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'lead', 1, ?5, ?5)
           ON CONFLICT (account_slug, subscriber_id) DO UPDATE SET username = COALESCE(excluded.username, username), last_message = excluded.last_message,
             last_role = 'lead', unread = unread + 1, last_inbound_at = excluded.last_inbound_at, updated_at = excluded.updated_at`,
        )
        .bind(ctx.slug, m.subscriber_id, m.username, clip(m.text, 300), at),
      insertEvent(r, ctx.slug, "dm_in", { source: m.source ?? null, subscriber_id: m.subscriber_id, actor_username: m.username, body: m.text }, at),
      bump(r, ctx.slug, "replies_received", at),
      r.prepare(`UPDATE accounts SET unread_count = (SELECT COALESCE(SUM(unread), 0) FROM fleet_threads WHERE account_slug = ?1) WHERE slug = ?1`).bind(ctx.slug),
    ]),
  );
  await pingFleet(ctx, `in:${m.subscriber_id}`);
}
export const noteInbound = (m: { subscriber_id: string; username: string | null; text: string; at?: number }, now = Date.now()) => writeInbound(tenant(), m, now);

// Something we sent (from the Send API transport in src/meta.ts, so every sender is covered: AI replies, flow bubbles,
// comment private replies, broadcasts, the owner's replies from the console). A failed one goes on the Errors tab too.
export async function writeSend(
  ctx: (Ctx & { source?: SendSource | string }) | null,
  s: { subscriber_id: string | null; comment_id?: string | null; username?: string | null; text: string; ok: boolean; error?: string | null; mid?: string | null; source?: string },
  now = Date.now(),
): Promise<void> {
  const r = ctx?.registry;
  if (!ctx || !r) return;
  const source = s.source ?? ctx.source ?? (s.comment_id ? "comment_dm" : "other");
  const stmts = [
    insertEvent(r, ctx.slug, "dm_out", { source, subscriber_id: s.subscriber_id, actor_username: s.username ?? null, body: s.text, status: s.ok ? "sent" : "failed", error: s.error ?? null, ref: s.mid ?? s.comment_id ?? null }, now),
    bump(r, ctx.slug, s.ok ? "dms_sent" : "send_errors", now),
  ];
  if (s.ok && s.subscriber_id) {
    // Answered: the thread is read. A manual reply also turns the thread's AI pill off (the console pauses it).
    stmts.push(
      r
        .prepare(
          `INSERT INTO fleet_threads (account_slug, subscriber_id, username, last_message, last_role, unread, updated_at) VALUES (?1, ?2, ?3, ?4, 'bot', 0, ?5)
           ON CONFLICT (account_slug, subscriber_id) DO UPDATE SET username = COALESCE(excluded.username, username), last_message = excluded.last_message,
             last_role = 'bot', unread = 0, needs_handoff = CASE WHEN ?6 = 'manual' THEN 0 ELSE needs_handoff END, updated_at = excluded.updated_at`,
        )
        .bind(ctx.slug, s.subscriber_id, s.username ?? null, clip(s.text, 300), now, source),
      r.prepare(`UPDATE accounts SET unread_count = (SELECT COALESCE(SUM(unread), 0) FROM fleet_threads WHERE account_slug = ?1) WHERE slug = ?1`).bind(ctx.slug),
    );
  }
  if (!s.ok) stmts.push(r.prepare(`UPDATE accounts SET last_error = ?2, last_error_at = ?3 WHERE slug = ?1`).bind(ctx.slug, clip(s.error ?? "send failed", 300), now));
  await quiet(r.batch(stmts));
  await pingFleet(ctx, `out:${s.subscriber_id ?? ""}`);
}
export const noteSend = (s: Parameters<typeof writeSend>[1], now = Date.now()) => writeSend(tenant(), s, now);

// A comment and where it got to. One row per comment (unique on its id), its status updated as it moves.
export async function noteComment(c: { comment_id: string; subscriber_id: string | null; username: string | null; text: string; keyword: string | null; status: string; error: string | null }, now = Date.now()): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r) return;
  const first = await r
    .prepare(`SELECT status FROM fleet_events WHERE account_slug = ?1 AND kind = 'comment' AND ref = ?2`)
    .bind(ctx.slug, c.comment_id)
    .first<{ status: string }>()
    .catch(() => null);
  const stmts = [
    r
      .prepare(
        `INSERT INTO fleet_events (account_slug, kind, subscriber_id, actor_username, trigger_keyword, body, status, error, ref, created_at)
         VALUES (?1, 'comment', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (account_slug, ref) WHERE kind = 'comment' DO UPDATE SET status = excluded.status, error = excluded.error,
           trigger_keyword = COALESCE(excluded.trigger_keyword, trigger_keyword)`,
      )
      .bind(ctx.slug, c.subscriber_id, c.username, c.keyword, clip(c.text), c.status, clip(c.error, 500), c.comment_id, now),
  ];
  // Counted once, the first time it matched a keyword.
  const matched = (s: string | undefined) => s !== undefined && s !== "ignored" && s !== "new";
  if (matched(c.status) && !matched(first?.status)) stmts.push(bump(r, ctx.slug, "comments_matched", now));
  await quiet(r.batch(stmts));
  await pingFleet(ctx, "comment");
}

export const notePublicReply = (commentId: string, text: string, ok: boolean, error: string | null = null, now = Date.now()) =>
  noteEvent("public_reply", { body: text, status: ok ? "sent" : "failed", error, ref: commentId }, now);

// Meta's rate limit started holding a budget on this account (src/meta.ts hold()).
export async function noteHold(budget: string, until: number, now = Date.now()): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r) return;
  await quiet(
    r.batch([
      r.prepare(`UPDATE accounts SET rate_limited_until = MAX(rate_limited_until, ?2) WHERE slug = ?1`).bind(ctx.slug, until),
      insertEvent(r, ctx.slug, "rate_limit", { source: budget, status: "held", body: `Meta rate limit on the ${budget} budget: held until ${new Date(until).toISOString()}` }, now),
    ]),
  );
  await pingFleet(ctx, "hold");
}

// A cron step or request failed (src/health.ts logError): the account's red dot and the Errors tab.
export async function noteError(kind: string, ref: string | null, message: string, now = Date.now()): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r) return;
  await quiet(
    r.batch([
      insertEvent(r, ctx.slug, "error", { source: kind, body: kind, error: message, ref }, now),
      r.prepare(`UPDATE accounts SET last_error = ?2, last_error_at = ?3 WHERE slug = ?1`).bind(ctx.slug, clip(`${kind}: ${message}`, 300), now),
    ]),
  );
}

// The AI handed a thread to a human (or the owner resumed it).
export async function noteHandoff(subscriberId: string, note: string | null, on = true, now = Date.now()): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r) return;
  const stmts = [r.prepare(`UPDATE fleet_threads SET needs_handoff = ?3, updated_at = MAX(updated_at, ?4) WHERE account_slug = ?1 AND subscriber_id = ?2`).bind(ctx.slug, subscriberId, on ? 1 : 0, now)];
  if (on) stmts.push(insertEvent(r, ctx.slug, "handoff", { subscriber_id: subscriberId, body: note, status: "needs_handoff" }, now));
  await quiet(r.batch(stmts));
  await pingFleet(ctx, "handoff");
}

// The per-thread AI switch (or the account's master switch) changed.
export async function noteThreadAi(subscriberId: string, on: boolean): Promise<void> {
  const ctx = tenant();
  if (!ctx?.registry) return;
  await quiet(ctx.registry.prepare(`UPDATE fleet_threads SET ai_enabled = ?3 WHERE account_slug = ?1 AND subscriber_id = ?2`).bind(ctx.slug, subscriberId, on ? 1 : 0).run());
}
export async function noteAccountAi(on: boolean): Promise<void> {
  const ctx = tenant();
  if (!ctx?.registry) return;
  await quiet(ctx.registry.prepare(`UPDATE accounts SET ai_enabled = ?2 WHERE slug = ?1`).bind(ctx.slug, on ? 1 : 0).run());
}

// The owner opened the thread in a console: no longer unread.
export async function noteRead(subscriberId: string): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r) return;
  await quiet(
    r.batch([
      r.prepare(`UPDATE fleet_threads SET unread = 0 WHERE account_slug = ?1 AND subscriber_id = ?2 AND unread > 0`).bind(ctx.slug, subscriberId),
      r.prepare(`UPDATE accounts SET unread_count = (SELECT COALESCE(SUM(unread), 0) FROM fleet_threads WHERE account_slug = ?1) WHERE slug = ?1`).bind(ctx.slug),
    ]),
  );
}

export async function noteSpend(micros: number, tokens: number, now = Date.now()): Promise<void> {
  const ctx = tenant();
  const r = ctx?.registry;
  if (!ctx || !r || (!micros && !tokens)) return;
  await quiet(
    r
      .prepare(
        `INSERT INTO fleet_daily (account_slug, day, ai_cost_micros, ai_tokens) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (account_slug, day) DO UPDATE SET ai_cost_micros = ai_cost_micros + excluded.ai_cost_micros, ai_tokens = ai_tokens + excluded.ai_tokens`,
      )
      .bind(ctx.slug, day(now), micros, tokens)
      .run(),
  );
}

export async function noteClick(now = Date.now()): Promise<void> {
  const ctx = tenant();
  if (!ctx?.registry) return;
  await quiet(bump(ctx.registry, ctx.slug, "link_clicks", now).run());
}

export async function noteWebhook(now = Date.now()): Promise<void> {
  const ctx = tenant();
  if (!ctx?.registry) return;
  await quiet(ctx.registry.prepare(`UPDATE accounts SET last_webhook_at = ?2 WHERE slug = ?1`).bind(ctx.slug, now).run());
}

// Old events go: the feed is for recent activity, the account databases keep the history.
export async function pruneEvents(registry: D1Database, now: number, days = 21): Promise<void> {
  await quiet(registry.prepare(`DELETE FROM fleet_events WHERE created_at < ?1`).bind(now - days * 86_400_000).run());
  await quiet(registry.prepare(`DELETE FROM fleet_daily WHERE day < ?1`).bind(day(now - 120 * 86_400_000)).run());
}
