// Comment-to-DM: a comment matching a trigger keyword gets a private reply DM,
// plus an optional public reply under the comment. When the commenter answers the DM, the setter takes over.

import { tenant } from "./context";
import { noteComment } from "./fleet_log";
import { isTest } from "./db";
import { alert, DB_BLIP, logError } from "./health";
import { recordBot, startCommentFlow } from "./flows";
import { dmKeywordOwner, dmWords, MAX_TRIGGERS, moreOf, type ExtraTrigger } from "./graph";
import { metaHeld, recentMedia, replyToComment, type MetaComment } from "./meta";
import { pace, type Env } from "./setter";

export interface Trigger {
  id: number;
  keyword: string;
  media_id: string | null;
  dm: string;
  public_reply: string | null;
  enabled: number;
  created_at: number;
  source: "comment" | "dm" | "story" | "mention" | "welcome" | "none";
  name: string | null;
  button_title: string | null;
  button_url: string | null;
  next_title: string | null;
  quick_replies: string | null;
  draft: string | null; // the editor's unpublished graph (JSON)
  more: string | null; // the When... card's other triggers (JSON ExtraTrigger[], src/graph.ts); NULL = just this one
  folder: string | null;
  updated_at: number | null;
  published_at: number | null;
  deleted_at: number | null; // in Trash
}

// "Next Post or Reel": a comment trigger published with this as its post waits for the first post or
// reel that goes up after that, locks onto it, and from then on works like any post trigger. One waits at a time.
export const NEXT_POST = "next";

// Locks the waiting trigger onto the first post published since it was armed (Publish, or switching it back on). Runs
// from the cron every minute and before matching each comment, so a comment that beats the cron to a brand-new post
// still gets its DM. A comment on a post we've seen comments on from before arming skips the Instagram call.
export async function lockNextPost(db: D1Database, token: string | null, now: number, mediaId?: string | null): Promise<void> {
  const armed = await db
    .prepare(`SELECT id, published_at FROM triggers WHERE source = 'comment' AND media_id = ?1 AND enabled = 1 AND deleted_at IS NULL ORDER BY published_at LIMIT 1`)
    .bind(NEXT_POST)
    .first<{ id: number; published_at: number }>();
  if (!armed || !token) return;
  if (mediaId && (await db.prepare(`SELECT 1 FROM comments WHERE media_id = ?1 AND created_at < ?2 LIMIT 1`).bind(mediaId, armed.published_at).first())) return;
  const first = (await recentMedia(token, 10))
    .filter((m) => m.media_product_type !== "AD" && Date.parse(m.timestamp ?? "") >= armed.published_at)
    .sort((a, b) => Date.parse(a.timestamp!) - Date.parse(b.timestamp!))[0];
  if (!first) return;
  await db
    .prepare(
      `UPDATE triggers SET media_id = ?2, updated_at = ?3,
         draft = CASE WHEN json_extract(draft, '$.trigger.media_id') = ?4 THEN json_set(draft, '$.trigger.media_id', ?2) ELSE draft END
       WHERE id = ?1 AND media_id = ?4`,
    )
    .bind(armed.id, first.id, now, NEXT_POST)
    .run();
}

const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

// Comma-separated keywords: any one of them matching is enough.
export function matches(keyword: string, comment: string): boolean {
  return keyword.split(",").some((k) => {
    if (k.trim() === "*") return true;
    const kw = words(k);
    return kw.trim() !== "" && words(comment).includes(kw);
  });
}

// Post-specific triggers win over account-wide ones; oldest first within each.
export async function findTrigger(db: D1Database, c: MetaComment): Promise<Trigger | null> {
  const { results } = await db
    .prepare(`SELECT * FROM triggers WHERE enabled = 1 AND deleted_at IS NULL AND source = 'comment' AND (media_id IS NULL OR media_id = ?1) ORDER BY media_id IS NULL, id`)
    .bind(c.media_id)
    .all<Trigger>();
  return results.find((t) => matches(t.keyword, c.text)) ?? null;
}

const pick = (lines: string, rand = Math.random()) => {
  const opts = lines.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return opts.length ? opts[Math.floor(rand * opts.length)] : null;
};

// Instagram allows 750 private replies an hour per account; stay under it with room to spare. Past the budget, or
// when Instagram says slow down, the comment waits (status queued) and the cron sends it later, oldest first. A
// private reply is allowed up to 7 days after the comment.
export const HOURLY_BUDGET = 700;
const HOUR = 60 * 60 * 1000;
const REPLY_WINDOW_MS = 7 * 24 * HOUR;
// Worth another try later: rate limits and Instagram/network hiccups. Anything else (comment deleted, already
// answered, bad template) fails for good.
const RETRYABLE = /rate|limit|too many|temporar|try again|timeout|timed out|network|fetch failed|instagram 5\d\d|code (1|2|4|17|32|613|80002)\b|2534040|thread does not exist/i;
// Instagram's answer when the account has opened too many new conversations lately (code 100, "The thread owner
// has archived or deleted this conversation, or the thread does not exist."): only first-time contacts get it, and
// only at high volume (2026-11-27: STYLE at twice its record plus a broadcast, 278 refused). It clears on its own,
// so those wait an hour between tries instead of hammering it.
const THROTTLED = /thread does not exist/i;
const THROTTLE_COOL_MS = 10 * 60_000;

// Private replies sent in the last hour. Counting reads one index row per reply, and every matched comment asks, so on
// a viral post that's up to 700 × 700 rows an hour. So the cron counts exactly once a minute and saves the part of the
// hour older than LATE_MS (setting `comment_sent_hour`, "<older>:<at>"), and a comment adds a live count of everything
// stamped after that. A send is stamped with the time its call started and written up to minutes later (the drain and
// the backfill stamp a whole pass with one time), so the last LATE_MS are always counted live: a cron run can't outlast
// it (Cloudflare stops one at 15 minutes), so no late write is missed. Replies that aged out of the hour since the save
// still count, so it can read a little high, never low.
const SENT_HOUR = "comment_sent_hour";
const SENT_FRESH_MS = 2 * 60_000;
const LATE_MS = 20 * 60_000;

async function countSentLastHour(db: D1Database, now: number): Promise<number> {
  const r = await db
    .prepare(`SELECT COUNT(*) n, COUNT(CASE WHEN sent_at > ?2 THEN 1 END) late FROM comments WHERE sent_at > ?1`)
    .bind(now - HOUR, now - LATE_MS)
    .first<{ n: number; late: number }>();
  const n = r?.n ?? 0;
  await db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(SENT_HOUR, `${n - (r?.late ?? 0)}:${now}`).run();
  return n;
}

// A caller's `now` can be older than the saved count (the backfill's pass time): the saved count is still the latest.
async function sentLastHour(db: D1Database, now: number): Promise<number> {
  const saved = (await db.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(SENT_HOUR).first<{ value: string }>())?.value;
  const [older, at] = (saved ?? "").split(":").map(Number);
  if (!saved || !(now - at <= SENT_FRESH_MS)) return countSentLastHour(db, now);
  const late = await db.prepare(`SELECT COUNT(*) n FROM comments WHERE sent_at > ?1`).bind(at - LATE_MS).first<{ n: number }>();
  return older + (late?.n ?? 0);
}

// A comment is saved as 'new' and only becomes 'ignored' once nothing matched it. If the database restarts in between
// (Cloudflare resets it when a query runs out of CPU), it stays 'new' and drainComments finishes it: Instagram's retry
// and the backfill would both find it saved and skip it.
export async function handleComment(db: D1Database, token: string | null, skoolLink: string, c: MetaComment, now: number): Promise<void> {
  const ins = await db
    .prepare(
      `INSERT OR IGNORE INTO comments (comment_id, subscriber_id, username, media_id, text, status, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'new', ?6)`,
    )
    .bind(c.comment_id, c.lead_id, c.username, c.media_id, c.text, now)
    .run();
  if (!ins.meta.changes) return; // webhook retry, or the backfill already saw it
  await matchComment(db, token, skoolLink, c, now);
}

async function matchComment(db: D1Database, token: string | null, skoolLink: string, c: MetaComment, now: number): Promise<void> {
  try {
    await matchOne(db, token, skoolLink, c, now);
  } finally {
    await mirrorComment(db, c.comment_id, now);
  }
}

// The fleet's Comments feed: where this comment got to (matched keyword, DM sent / queued / repeat / ignored / failed).
// One registry row per comment, updated as it moves. Nothing outside a fleet (src/fleet_log.ts).
export async function mirrorComment(db: D1Database, commentId: string, now = Date.now()): Promise<void> {
  if (!tenant()?.registry) return;
  const r = await db
    .prepare(`SELECT c.comment_id, c.subscriber_id, c.username, c.text, c.status, c.error, t.keyword FROM comments c LEFT JOIN triggers t ON t.id = c.trigger_id WHERE c.comment_id = ?1`)
    .bind(commentId)
    .first<{ comment_id: string; subscriber_id: string | null; username: string | null; text: string; status: string; error: string | null; keyword: string | null }>()
    .catch(() => null);
  if (r) await noteComment(r, now);
}

async function matchOne(db: D1Database, token: string | null, skoolLink: string, c: MetaComment, now: number): Promise<void> {
  await lockNextPost(db, token, now, c.media_id).catch((e) => logError(db, "next post lock", c.media_id, e, now));
  const trigger = await findTrigger(db, c);
  if (!trigger) {
    await db.prepare(`UPDATE comments SET status = 'ignored' WHERE comment_id = ?1`).bind(c.comment_id).run();
    return;
  }
  if ((await sentLastHour(db, now)) >= HOURLY_BUDGET) {
    await db.prepare(`UPDATE comments SET status = 'queued', trigger_id = ?2, retry_at = ?3 WHERE comment_id = ?1`).bind(c.comment_id, trigger.id, now).run();
    return;
  }
  await sendCommentDm(db, token, skoolLink, c, trigger, now, now);
}

// The private reply (and the public one) for a matched comment. `at` = when the comment came in.
async function sendCommentDm(db: D1Database, token: string | null, skoolLink: string, c: MetaComment, trigger: Trigger, at: number, now: number): Promise<void> {
  // One DM per person per trigger, so a lead commenting the keyword twice isn't spammed.
  const repeat = await db
    .prepare(`SELECT 1 FROM comments WHERE subscriber_id = ?1 AND trigger_id = ?2 AND status = 'sent' AND comment_id != ?3`)
    .bind(c.lead_id, trigger.id, c.comment_id)
    .first();
  if (repeat) {
    await db.prepare(`UPDATE comments SET status = 'repeat', trigger_id = ?2 WHERE comment_id = ?1`).bind(c.comment_id, trigger.id).run();
    return;
  }

  try {
    if (!token) throw new Error("instagram not connected: open /auth/start");
    // The flow's first message is the private reply (buttons and quick replies ride along, see flows.ts). Only a
    // tap or a reply opens the 24h window, so the rest of the flow waits for that.
    const sent = await startCommentFlow({ DB: db, SKOOL_LINK: skoolLink }, token, trigger, c.comment_id, c.lead_id, c.text, now);
    if (!sent) {
      await db.prepare(`UPDATE comments SET status = 'repeat', trigger_id = ?2 WHERE comment_id = ?1`).bind(c.comment_id, trigger.id).run();
      return;
    }
    // The comment goes into the thread as context for the setter, then our DM. No last_inbound_at: a comment
    // doesn't open the 24h window, so nothing else sends until the lead answers the DM.
    await db.batch([
      db
        .prepare(
          `INSERT INTO leads (subscriber_id, username, created_at, test) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (subscriber_id) DO UPDATE SET username = COALESCE(excluded.username, username), test = MAX(test, excluded.test)`,
        )
        .bind(sent.lead_id, c.username, now, isTest(c.text) ? 1 : 0),
      db
        .prepare(`INSERT INTO messages (subscriber_id, role, text, created_at) VALUES (?1, 'lead', ?2, ?3)`)
        .bind(sent.lead_id, `[commented on your post] ${c.text}`, now),
      recordBot(db, sent.lead_id, sent.text, sent.mid, now),
      db.prepare(`UPDATE comments SET status = 'sent', trigger_id = ?2, sent_at = ?3, error = NULL WHERE comment_id = ?1`).bind(c.comment_id, trigger.id, now),
    ]);
  } catch (e) {
    const row = await db.prepare(`SELECT attempts FROM comments WHERE comment_id = ?1`).bind(c.comment_id).first<{ attempts: number }>();
    const attempts = (row?.attempts ?? 0) + 1;
    const retry = RETRYABLE.test(String(e)) && attempts < 12 && now - at < REPLY_WINDOW_MS;
    // 2, 4, 8 ... minutes, capped at an hour.
    const throttled = THROTTLED.test(String(e));
    const wait = throttled ? HOUR : Math.min(HOUR, 2 ** attempts * 60_000);
    await db
      .prepare(`UPDATE comments SET status = ?2, trigger_id = ?3, error = ?4, attempts = ?5, retry_at = ?6 WHERE comment_id = ?1`)
      .bind(c.comment_id, retry ? "queued" : "failed", trigger.id, String(e), attempts, retry ? now + wait : null)
      .run();
    if (throttled)
      await db.prepare(`INSERT INTO settings (key, value) VALUES ('comment_throttled_at', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(now)).run();
    return;
  }

  const reply = trigger.public_reply ? pick(trigger.public_reply) : null;
  if (reply && token) await replyToComment(token, c.comment_id, reply).catch((e) => logError(db, "public reply", c.comment_id, e, now));
}

// The keyword a refused commenter is told to DM: the automation's first real keyword (handleInboundFlow in flows.ts
// runs that automation for them when they DM it). None on automations that don't reply publicly, or on "*".
const offer = (t: { keyword: string; public_reply: string | null }) =>
  t.public_reply?.trim() ? t.keyword.split(",").map((k) => k.trim()).find((k) => k && k !== "*") : undefined;

// A comment whose DM Instagram refused as too many new conversations gets a public reply saying to DM the keyword
// instead: a conversation they open isn't capped, and handleInboundFlow answers it with the automation they commented
// for. Newest first (they
// may still be looking), 8 a minute. Their queued retry stays; if the DM automation got it to them first, the retry
// finds the flow already ran and marks itself repeat.
const FALLBACK_REPLIES = [
  "insta's limiting my auto DMs since so many people commented 😅 DM me {kw} and i'll send it right over",
  "this normally hits your DMs automatically but insta's capping me rn from all the comments. DM me {kw} and it's yours",
  "insta only lets me start so many new chats at once. if you DM me {kw} first it goes straight through",
];
export async function tellRefused(db: D1Database, token: string | null, now: number): Promise<number> {
  if (!token) return 0;
  const { results } = await db
    .prepare(
      `SELECT c.comment_id, c.trigger_id, t.keyword, t.public_reply FROM comments c JOIN triggers t ON t.id = c.trigger_id
       WHERE c.status = 'queued' AND c.fallback_at IS NULL AND c.error LIKE '%thread does not exist%' AND c.created_at > ?1
         AND NOT EXISTS (SELECT 1 FROM flow_starts f WHERE f.trigger_id = c.trigger_id AND f.subscriber_id = c.subscriber_id AND f.status = 'sent')
       ORDER BY c.created_at DESC LIMIT 8`,
    )
    .bind(now - REPLY_WINDOW_MS)
    .all<{ comment_id: string; trigger_id: number; keyword: string; public_reply: string | null }>();
  if (!results.length) return 0;
  for (const id of new Set(results.map((r) => r.trigger_id))) {
    const r = results.find((x) => x.trigger_id === id)!;
    const kw = offer(r);
    if (kw) await addDmTrigger(db, id, kw, now).catch((e) => logError(db, "auto DM trigger", String(id), e, now));
  }
  for (const r of results) {
    const kw = offer(r);
    if (kw) {
      const text = FALLBACK_REPLIES[Math.floor(Math.random() * FALLBACK_REPLIES.length)].replace("{kw}", kw.toUpperCase());
      await replyToComment(token, r.comment_id, text).catch((e) => logError(db, "public reply", r.comment_id, e, now));
    }
    await db.prepare(`UPDATE comments SET fallback_at = ?2 WHERE comment_id = ?1`).bind(r.comment_id, kw ? now : 0).run();
  }
  return results.length;
}

// The public reply above tells people to DM the keyword, so while Instagram refuses an automation's comment DMs it
// gets a DM keyword trigger for that word, unless a live automation already answers it (a DM keyword starts only one,
// graph.ts dmKeywordOwner). People who DM it without commenting (they read the reply under someone else's comment)
// then get it too, and every run counts on the one card. Marked auto in the When... card; it stays until removed.
export async function addDmTrigger(db: D1Database, id: number, kw: string, now: number): Promise<boolean> {
  const t = await db.prepare(`SELECT * FROM triggers WHERE id = ?1 AND enabled = 1 AND deleted_at IS NULL`).bind(id).first<Trigger>();
  const words = dmWords([{ source: "dm", keyword: kw, media_id: null, public_reply: null }]);
  if (!t || (await dmKeywordOwner(db, -1, words))) return false;
  const more = moreOf(t);
  if (more.length >= MAX_TRIGGERS - 1) return false;
  const taken = new Set(more.map((x) => x.id));
  const extra: ExtraTrigger = { source: "dm", keyword: kw.toUpperCase(), media_id: null, public_reply: null, id: ["auto", "auto2", "auto3"].find((x) => !taken.has(x)) ?? `auto${now}`, auto: true };
  // An unpublished draft gets it too, or publishing that draft would drop it.
  let draft = t.draft;
  try {
    if (draft) draft = JSON.stringify({ ...JSON.parse(draft), more: [...((JSON.parse(draft).more as ExtraTrigger[] | undefined) ?? []), extra] });
  } catch {
    /* a broken draft is replaced by the live graph when the editor opens it */
  }
  await db.prepare(`UPDATE triggers SET more = ?2, draft = ?3 WHERE id = ?1`).bind(id, JSON.stringify([...more, extra]), draft).run();
  console.log(`automation ${id}: added DM keyword ${extra.keyword} (Instagram is refusing its comment DMs)`);
  return true;
}

// The comments refused before the reply above existed (fallback_at = -1, held by hand on 2026-11-27) get it slowly, with
// an apology: one a minute at a random second, newest first, wordings rotated, since Meta's spam rules look at volume
// and at repeated text. Any reply error other than a deleted comment stops the backlog for a day and alerts the phone.
const BACKLOG_REPLIES = [
  "sorry for the wait! so many people commented that insta stopped letting me DM everyone. DM me {kw} and i'll send it over",
  "my bad this took a minute, insta capped my DMs from all the comments. just DM me {kw} and it's yours",
  "insta wouldn't let me DM everyone at once 😅 DM me {kw} and i'll send it straight to you",
  "didn't forget you! too many comments came in at once, DM me {kw} and i'll send it",
];
const GONE = /does not exist|cannot be loaded|deleted/i;
export async function tellBacklog(env: Env, token: string | null, now: number, rand = Math.random): Promise<boolean> {
  const db = env.DB;
  if (!token) return false;
  const paused = Number((await db.prepare(`SELECT value FROM settings WHERE key = 'backlog_replies_paused_until'`).first<{ value: string }>())?.value ?? 0);
  if (now < paused) return false;
  const { results } = await db
    .prepare(
      `SELECT c.comment_id, t.keyword, t.public_reply FROM comments c JOIN triggers t ON t.id = c.trigger_id
       WHERE c.status = 'queued' AND c.fallback_at = -1 AND c.created_at > ?1
         AND NOT EXISTS (SELECT 1 FROM flow_starts f WHERE f.trigger_id = c.trigger_id AND f.subscriber_id = c.subscriber_id AND f.status = 'sent')
       ORDER BY c.created_at DESC LIMIT 10`,
    )
    .bind(now - REPLY_WINDOW_MS)
    .all<{ comment_id: string; keyword: string; public_reply: string | null }>();
  const last = Number((await db.prepare(`SELECT value FROM settings WHERE key = 'backlog_reply_n'`).first<{ value: string }>())?.value ?? 0);
  for (const r of results) {
    const kw = offer(r);
    if (!kw) {
      await db.prepare(`UPDATE comments SET fallback_at = 0 WHERE comment_id = ?1`).bind(r.comment_id).run();
      continue;
    }
    await pace.sleep(Math.floor(rand() * 45_000));
    const text = BACKLOG_REPLIES[(last + 1) % BACKLOG_REPLIES.length].replace("{kw}", kw.toUpperCase());
    try {
      await replyToComment(token, r.comment_id, text);
      await db.batch([
        db.prepare(`UPDATE comments SET fallback_at = ?2 WHERE comment_id = ?1`).bind(r.comment_id, now),
        db.prepare(`INSERT INTO settings (key, value) VALUES ('backlog_reply_n', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(last + 1)),
      ]);
    } catch (e) {
      if (GONE.test(String(e))) {
        await db.prepare(`UPDATE comments SET fallback_at = 0 WHERE comment_id = ?1`).bind(r.comment_id).run();
        return false;
      }
      // Our own database restarting isn't Instagram pushing back: try again next minute.
      if (DB_BLIP.test(String(e))) return false;
      await db.prepare(`INSERT INTO settings (key, value) VALUES ('backlog_replies_paused_until', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(now + 24 * HOUR)).run();
      await logError(db, "backlog public reply", r.comment_id, e, now);
      await alert(env, "backlog_replies", "backlog replies stopped", `Instagram refused a public reply, so the catch-up replies are paused for 24h: ${String(e).slice(0, 300)}`, now);
      return false;
    }
    return true;
  }
  return false;
}

// Cron: send queued private replies, oldest first, inside what's left of the hour's budget (at most 40 a minute so a
// backlog drains steadily instead of in one burst). Past the 7-day window they expire.
export async function drainComments(db: D1Database, token: string | null, skoolLink: string, now: number): Promise<number> {
  await db.prepare(`UPDATE comments SET status = 'expired' WHERE status IN ('queued', 'new') AND created_at < ?1`).bind(now - REPLY_WINDOW_MS).run();
  // Comments a database restart cut off before they were matched (see handleComment). Not the last 90 s: their webhook
  // may still be running.
  const { results: cut } = await db
    .prepare(`SELECT comment_id, subscriber_id, username, media_id, text FROM comments WHERE status = 'new' AND created_at < ?1 ORDER BY created_at LIMIT 20`)
    .bind(now - 90_000)
    .all<{ comment_id: string; subscriber_id: string; username: string | null; media_id: string | null; text: string }>();
  for (const r of cut) await matchComment(db, token, skoolLink, { comment_id: r.comment_id, lead_id: r.subscriber_id, username: r.username, media_id: r.media_id, text: r.text }, now);
  await tellRefused(db, token, now).catch((e) => logError(db, "refused comment reply", null, e, now));
  const room = Math.min(40, HOURLY_BUDGET - (await countSentLastHour(db, now)));
  if (room <= 0) return 0;
  // DMs Instagram refused as too many new conversations wait while it's still refusing live comments (the live ones
  // are the probe), then go 4 a minute, so retries never pile onto the throttle and push it to a full block.
  const last = Number((await db.prepare(`SELECT value FROM settings WHERE key = 'comment_throttled_at'`).first<{ value: string }>())?.value ?? 0);
  const throttledRoom = now - last > THROTTLE_COOL_MS ? Math.min(4, room) : 0;
  const { results } = await db
    .prepare(
      `SELECT * FROM (SELECT * FROM comments WHERE status = 'queued' AND retry_at <= ?1 AND (error IS NULL OR error NOT LIKE '%thread does not exist%') ORDER BY created_at LIMIT ?2)
       UNION ALL
       SELECT * FROM (SELECT * FROM comments WHERE status = 'queued' AND retry_at <= ?1 AND error LIKE '%thread does not exist%' ORDER BY created_at LIMIT ?3)`,
    )
    .bind(now, room - throttledRoom, throttledRoom)
    .all<{ comment_id: string; subscriber_id: string; username: string | null; media_id: string | null; text: string; trigger_id: number; created_at: number }>();
  for (const r of results) {
    // Meta's rate limit came back mid-pass: the rest keep their tries (and their own error) for after it.
    if (metaHeld()) break;
    const trigger = await db.prepare(`SELECT * FROM triggers WHERE id = ?1 AND enabled = 1 AND deleted_at IS NULL`).bind(r.trigger_id).first<Trigger>();
    if (!trigger) {
      await db.prepare(`UPDATE comments SET status = 'ignored' WHERE comment_id = ?1`).bind(r.comment_id).run();
      continue;
    }
    const c: MetaComment = { comment_id: r.comment_id, lead_id: r.subscriber_id, username: r.username, media_id: r.media_id, text: r.text };
    await sendCommentDm(db, token, skoolLink, c, trigger, r.created_at, now);
    await mirrorComment(db, c.comment_id, now);
  }
  return results.length;
}
