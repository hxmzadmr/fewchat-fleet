// The fleet's front door (REGISTRY_DB bound). Every request is resolved to an account, or to the fleet console,
// before any of FewChat's own code runs:
//
//   /                          -> /fleet
//   /fleet, /fleet/*           the fleet console: overview, unified inbox, live activity, templates, ingest (src/fleet.ts)
//   /meta/:appId               one Meta app's webhooks; each entry goes to the account it's for (entry[].id)
//   /meta/:appId/deauthorize   ...and that app's deauthorize / data-deletion callbacks
//   /meta/:appId/data-deletion
//   /auth/callback             the OAuth redirect URI every Meta app shares; the account comes from a cookie
//   /a/:slug/*                 one account's own FewChat (console, /auth/start, tracked links, flow buttons), prefix
//                              stripped on the way in and put back on the way out (src/basepath.ts)
//   /privacy, /terms, /data-deletion   the public pages Meta asks for, naming every account

import { FAVICON, FAVICON_SVG } from "./theme";
import { getSetting } from "./db";
import { logError } from "./health";
import { handleAuth, handlePayload, login, route } from "./index";
import { parseSignedRequest, verifySignature } from "./meta";
import { legalPage } from "./pages";
import { withSettings } from "./settings";
import { ACCOUNT_PATH, rewriteResponse, stripBase } from "./basepath";
import { fleetConsole } from "./fleet";
import { syncAccountRow } from "./fleet_jobs";
import { accountDb, accountByIg, appSecret, baseOf, getAccount, getMetaApp, listAccounts, splitByAccount, withAccount, SLUG_RE, type Account, type MetaApp } from "./tenant";
import type { Env } from "./setter";

const ACCT_COOKIE = "fleet_acct";
const html = { "Content-Type": "text/html; charset=utf-8" };

function busyPage(): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3">
<title>One sec</title>${FAVICON}<body style="margin:0;display:grid;place-items:center;height:100vh;background:#000;color:#a8a8a8;font:15px -apple-system,system-ui,sans-serif">Busy for a second, reloading…</body>`,
    { status: 503, headers: { ...html, "Retry-After": "3" } },
  );
}

const notFound = (what = "Not found") => new Response(what, { status: 404 });

export async function fleetRoute(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  try {
    if (p === "/") return Response.redirect(`${url.origin}/fleet`, 302);
    if (p === "/favicon.ico") return new Response(FAVICON_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    if (p === "/fleet" || p.startsWith("/fleet/")) return await fleetConsole(req, env, ctx);
    if (p === "/login") return Response.redirect(`${url.origin}/fleet/login${url.search}`, 302);
    if (p === "/logout") return Response.redirect(`${url.origin}/fleet/logout`, 302);

    const meta = p.match(/^\/meta\/([A-Za-z0-9_-]{1,40})(?:\/(deauthorize|data-deletion))?$/);
    if (meta) {
      const app = await getMetaApp(env, meta[1]);
      if (!app) return notFound("unknown meta app");
      return meta[2] ? await fleetRevoke(req, env, app, meta[2]) : await fleetWebhook(req, env, ctx, app);
    }
    if (p === "/auth/callback") return await fleetCallback(req, env);
    if (p === "/privacy" || p === "/terms" || p === "/data-deletion") return legalPage(p, await everyone(env));

    const acct = p.match(/^\/a\/([^/]+)(\/.*)?$/);
    if (acct) return await accountRequest(req, env, ctx, acct[1]);
    return notFound();
  } catch (e) {
    console.error(`fleet ${req.method} ${p}:`, e);
    if (req.method === "GET" && (p.startsWith("/fleet") || p.startsWith("/a/"))) return busyPage();
    return new Response("temporarily unavailable", { status: 503, headers: { "Retry-After": "5" } });
  }
}

// "@a, @b and @c": who the public pages are about.
async function everyone(env: Env): Promise<string> {
  const handles = (await listAccounts(env).catch(() => [])).map((a) => `@${a.handle}`);
  if (!handles.length) return "the Instagram accounts it manages";
  const list = handles.length === 1 ? handles[0] : `${handles.slice(0, -1).join(", ")} and ${handles.at(-1)}`;
  return `the Instagram account${handles.length > 1 ? "s" : ""} ${list}`;
}

// One account's FewChat, under /a/:slug. Its own router runs on the stripped path inside the account.
async function accountRequest(req: Request, env: Env, ctx: ExecutionContext, slug: string): Promise<Response> {
  const url = new URL(req.url);
  const account = SLUG_RE.test(slug) ? await getAccount(env, slug) : null;
  if (!account) return notFound(`No account "${slug}" in the fleet.`);
  const base = baseOf(slug);
  const inner = stripBase(req, base);
  const ip = new URL(inner.url).pathname;
  // One login for the whole fleet: an account's own /login and the console's Instagram sign-in go to it. (A session
  // from an account's Instagram login would be signed with its Meta app's secret, which accounts on the same app share.)
  if (ip === "/login" || ip === "/auth/login") return Response.redirect(`${url.origin}/fleet/login?next=${encodeURIComponent(`${base}/admin/dashboard`)}`, 302);
  if (ip === "/logout") return Response.redirect(`${url.origin}/fleet/logout`, 302);
  if (!ACCOUNT_PATH.test(ip)) return notFound();
  return withAccount(env, account, async (e) => {
    try {
      await login(e);
      let res = await route(inner, e, ctx);
      if (ip === "/auth/start" && /^https:\/\/([a-z]+\.)?(instagram|facebook)\.com\//.test(res.headers.get("Location") ?? "")) res = remember(res, slug);
      return await rewriteResponse(res, base, url.origin);
    } catch (err) {
      await logError(e.DB, "request", `${req.method} ${base}${ip}`, err).catch(() => {});
      if (req.method === "GET" && ip.startsWith("/admin")) return busyPage();
      return new Response("temporarily unavailable", { status: 503, headers: { "Retry-After": "5" } });
    }
  });
}

// The OAuth start remembers which account is connecting: every app shares the one redirect URI, /auth/callback.
function remember(res: Response, slug: string): Response {
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", `${ACCT_COOKIE}=${slug}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=900`);
  return out;
}

async function fleetCallback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const slug = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${ACCT_COOKIE}=([a-z0-9-]+)`))?.[1] ?? "";
  const account = slug ? await getAccount(env, slug) : null;
  if (!account) {
    return new Response(`<!doctype html><meta charset="utf-8"><title>Connect again</title>${FAVICON}<body style="font:15px system-ui;padding:40px">That sign-in expired or was opened in another browser. Open <b>Fleet → the account → Connect</b> again (<code>/a/&lt;slug&gt;/auth/start</code>).</body>`, {
      status: 400,
      headers: html,
    });
  }
  const base = baseOf(account.slug);
  return withAccount(env, account, async (e) => {
    await login(e);
    const res = await handleAuth(req, e, "/auth/callback");
    await syncAccountRow(env, account, await withSettings(e));
    const out = await rewriteResponse(res, base, url.origin);
    const done = new Response(out.body, out);
    done.headers.append("Set-Cookie", `${ACCT_COOKIE}=; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    return done;
  });
}

// Which account an entry is for. Normally the registry knows (ig_user_id, filled at connect); right after a connect
// the webhook can beat the sync, so accounts on this app that don't have it yet are asked (their own settings).
async function resolveAccount(env: Env, app: MetaApp, igId: string): Promise<Account | null> {
  const hit = await accountByIg(env, igId);
  if (hit) return hit;
  const { results } = await env.REGISTRY_DB!.prepare(`SELECT * FROM accounts WHERE meta_app_id = ?1 AND ig_user_id IS NULL AND status = 'active'`).bind(app.id).all<Account>();
  for (const a of results) {
    const id = await getSetting(accountDb(env, a), "ig_account_id").catch(() => null);
    if (id === igId) {
      await env.REGISTRY_DB!.prepare(`UPDATE accounts SET ig_user_id = ?2 WHERE slug = ?1`).bind(a.slug, igId).run().catch(() => {});
      return { ...a, ig_user_id: igId };
    }
  }
  return null;
}

async function fleetWebhook(req: Request, env: Env, ctx: ExecutionContext, app: MetaApp): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const ok = url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === app.verify_token;
    return ok ? new Response(url.searchParams.get("hub.challenge") ?? "") : new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  if (!(await verifySignature(await appSecret(env, app), raw, req.headers.get("X-Hub-Signature-256")))) return new Response("bad signature", { status: 401 });
  const payload = JSON.parse(raw);
  let failed = 0;
  for (const [igId, part] of splitByAccount(payload)) {
    const account = await resolveAccount(env, app, igId);
    // Not ours, on another app, or paused: acknowledged and dropped (Meta would retry a non-2xx for days).
    if (!account || account.meta_app_id !== app.id || account.status !== "active") continue;
    try {
      await withAccount(env, account, async (e0) => {
        await login(e0);
        const e = await withSettings(e0);
        await handlePayload(e, ctx, await getSetting(e.DB, "ig_token"), part);
      });
    } catch (err) {
      failed++;
      console.error(`fleet webhook (${account.slug}):`, err);
      await withAccount(env, account, async (e) => logError(e.DB, "request", "POST /meta (fleet)", err)).catch(() => {});
    }
  }
  // A failure gets Meta's retry; the accounts that already handled the payload skip what they've seen (message ids).
  return failed ? new Response("temporarily unavailable", { status: 503, headers: { "Retry-After": "5" } }) : new Response("ok");
}

// The app was removed from an Instagram account, or its data deletion asked for: find which of this app's accounts
// it was (by the ids Meta uses) and drop that account's Instagram connection, like a single install does.
async function fleetRevoke(req: Request, env: Env, app: MetaApp, which: string): Promise<Response> {
  if (req.method !== "POST") return legalPage(`/${which === "data-deletion" ? "data-deletion" : "privacy"}`, await everyone(env));
  const form = await req.formData().catch(() => null);
  const sr = form ? String(form.get("signed_request") ?? "") : null;
  const data = await parseSignedRequest(await appSecret(env, app), sr);
  if (!data) return new Response("bad signed_request", { status: 400 });
  const { results } = await env.REGISTRY_DB!.prepare(`SELECT * FROM accounts WHERE meta_app_id = ?1`).bind(app.id).all<Account>();
  for (const a of results) {
    const db = accountDb(env, a);
    const ids = await db
      .prepare(`SELECT value FROM settings WHERE key IN ('ig_user_id', 'ig_account_id')`)
      .all<{ value: string }>()
      .then((r) => r.results.map((x) => x.value))
      .catch(() => [] as string[]);
    if (!ids.includes(data.user_id) && a.ig_user_id !== data.user_id) continue;
    await db.prepare(`DELETE FROM settings WHERE key IN ('ig_token', 'ig_token_at', 'ig_user_id', 'page_id', 'page_token', 'page_checked_at')`).run();
    await env.REGISTRY_DB!.prepare(`UPDATE accounts SET token_ok = 0, last_error = 'Instagram removed the app (deauthorized)', last_error_at = ?2 WHERE slug = ?1`).bind(a.slug, Date.now()).run();
  }
  if (which === "deauthorize") return new Response("ok");
  const code = crypto.randomUUID();
  return Response.json({ url: `${new URL(req.url).origin}/data-deletion?code=${code}`, confirmation_code: code });
}
