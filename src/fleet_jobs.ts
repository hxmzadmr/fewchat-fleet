// Fleet background work: the send queue's consumer and the staggered cron. Each job / account runs inside its
// account (withAccount) on the exact same code a single install runs (runSendJobs, runCron in src/index.ts).

import { getSetting } from "./db";
import { login, runCron } from "./index";
import { ownerId } from "./session";
import { runSendJobs, type Env, type SendJob } from "./setter";
import { withSettings } from "./settings";
import { pruneEvents } from "./fleet_log";
import { getAccount, nextBatch, withAccount, type Account, type FleetJob } from "./tenant";

// The registry's view of one account, refreshed after its cron run and after an OAuth connect: is a token stored, the
// Instagram account id webhooks will carry (entry[].id), the autopilot switch for the sidebar pill.
export async function syncAccountRow(env: Env, account: Account, e: Env, now = Date.now(), cron = false): Promise<void> {
  const r = env.REGISTRY_DB;
  if (!r) return;
  try {
    const token = await getSetting(e.DB, "ig_token");
    let igId = await getSetting(e.DB, "ig_account_id");
    if (!igId && token) igId = await ownerId(e).catch(() => null);
    const sets = [`token_ok = ?2`, `ig_user_id = COALESCE(?3, ig_user_id)`];
    const binds: unknown[] = [account.slug, token ? 1 : 0, igId];
    if (e.AUTOPILOT != null) {
      sets.push(`ai_enabled = ?${binds.length + 1}`);
      binds.push(e.AUTOPILOT === "true" ? 1 : 0);
    }
    if (cron) {
      sets.push(`last_cron_at = ?${binds.length + 1}`);
      binds.push(now);
    }
    await r.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE slug = ?1`).bind(...binds).run();
  } catch (err) {
    // Typically: that Instagram account is already registered under another slug (accounts_ig is unique).
    await r
      .prepare(`UPDATE accounts SET last_error = ?2, last_error_at = ?3 WHERE slug = ?1`)
      .bind(account.slug, `registry sync: ${String(err).slice(0, 300)}`, now)
      .run()
      .catch(() => {});
  }
}

// Queue: jobs arrive as { accountSlug, job } (the producer is wrapped in scopedEnv). Grouped per account so each
// account's database is resolved once per batch; a malformed or orphaned job is acknowledged (a retry can't fix it).
export async function fleetQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const groups = new Map<string, { msgs: Message<unknown>[]; jobs: SendJob[] }>();
  for (const m of batch.messages) {
    const b = m.body as Partial<FleetJob> | null;
    if (!b || typeof b.accountSlug !== "string" || !b.job || typeof b.job.draft_id !== "number") {
      m.ack();
      continue;
    }
    const g = groups.get(b.accountSlug) ?? { msgs: [], jobs: [] };
    g.msgs.push(m);
    g.jobs.push(b.job);
    groups.set(b.accountSlug, g);
  }
  for (const [slug, g] of groups) {
    const account = await getAccount(env, slug);
    if (!account) {
      for (const m of g.msgs) m.ack();
      continue;
    }
    try {
      await withAccount(env, account, async (e) => {
        await login(e);
        await runSendJobs(await withSettings(e), g.jobs);
      });
      for (const m of g.msgs) m.ack();
    } catch (err) {
      console.error(`fleet queue (${slug}):`, err);
      for (const m of g.msgs) m.retry();
    }
  }
}

// Cron: FLEET_CRON_BATCH accounts per minute (default 5), one after another, round-robin from the registry's cursor.
// With 30 accounts each one's missed-DM sync, delayed flow steps, broadcasts and health checks run every 6 minutes;
// live conversations don't wait on it (webhooks answer them straight away).
export async function fleetScheduled(env: Env): Promise<void> {
  const now = Date.now();
  const size = Math.max(1, Math.min(30, Number(env.FLEET_CRON_BATCH) || 5));
  const batch = await nextBatch(env, size);
  for (const a of batch) {
    try {
      await withAccount(env, a, async (e0) => {
        await login(e0);
        const e = await withSettings(e0);
        await runCron(e);
        await syncAccountRow(env, a, e, Date.now(), true);
      });
    } catch (err) {
      console.error(`fleet cron (${a.slug}):`, err);
      await env.REGISTRY_DB?.prepare(`UPDATE accounts SET last_error = ?2, last_error_at = ?3, last_cron_at = ?3 WHERE slug = ?1`)
        .bind(a.slug, `cron: ${String(err).slice(0, 300)}`, Date.now())
        .run()
        .catch(() => {});
    }
  }
  if (env.REGISTRY_DB && new Date(now).getUTCMinutes() === 0) await pruneEvents(env.REGISTRY_DB, now, Number(env.FLEET_EVENT_DAYS) || 21);
}
