// The fleet console: every account in one place. Same look as an account's own console (src/theme.ts HEAD), with
// the fleet sidebar (src/fleet_nav.ts) and these pages:
//
//   /fleet                     Overview: every account's health, connection, today's numbers; Meta apps; AI check
//   /fleet/accounts/new        register an account (its D1 binding comes from scripts/add-account.mjs)
//   /fleet/inbox               Unified Inbox: every account's DM threads, newest first; reply without switching
//   /fleet/activity            Live Activity: Comments / Sent / Errors across every account, refreshing live
//   /fleet/templates           Master Flows: AI profiles (prompt + knowledge + model) and flows cloned between accounts
//   /fleet/ingest              POST: outside tools log their DMs / comments / errors into the fleet (INGEST_SECRET)
//
// Fleet pages read REGISTRY_DB only (one query each); a single thread opened from the Unified Inbox reads that one
// account's own database.

import { HEAD, LOGO, icon } from "./theme";
import { chat, replyText, aiProfile, type AiEnv } from "./ai";
import { encryptSecret } from "./crypto";
import * as db from "./db";
import { manualReply } from "./dashboard";
import { dmKeywordOwner, dmWords, editorGraph, publish, validate, type Graph } from "./graph";
import { login } from "./index";
import { withSettings } from "./settings";
import { withSource } from "./context";
import { noteRead, noteThreadAi, writeEvent, writeInbound, writeSend, type EventKind } from "./fleet_log";
import { clearFleetCookie, fleetLoginPage, fleetPassword, fleetSessionCookie, isFleetAdmin, safeNext } from "./fleet_auth";
import { FLEET_CSS, fleetNav, type FleetSection } from "./fleet_nav";
import { accountDb, baseOf, getAccount, healthOf, listAccounts, withAccount, SLUG_RE, type Account, type MetaApp } from "./tenant";
import type { Trigger } from "./comments";
import type { Env } from "./setter";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const htmlHeaders = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
const DAY_MS = 86_400_000;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < DAY_MS / 1000) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const time = (ms: number) => `<time data-t="${ms}" title="${new Date(ms).toISOString()}">${ago(ms)}</time>`;
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros >= 1e7 ? 0 : 2)}`;

// Extra styles for the fleet pages, on top of the console's own.
const PAGE_CSS = `
.ft{width:100%;border-collapse:collapse;font-size:13px}.ft th{text-align:left;color:var(--mut);font-weight:600;font-size:12px;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
.ft td{padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:middle}.ft tr:last-child td{border-bottom:0}.ft td.n{text-align:right;font-variant-numeric:tabular-nums}
.ft .acc{display:flex;align-items:center;gap:8px;font-weight:600;white-space:nowrap}.ft small{color:var(--mut);font-weight:400}
.scroll{overflow-x:auto}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:16px}
.kpi{border:1px solid var(--line);border-radius:12px;padding:12px 14px}.kpi b{display:block;font-size:22px;line-height:28px}.kpi span{color:var(--mut);font-size:12px}
.tabs{display:flex;gap:6px;margin:0 0 14px;flex-wrap:wrap}.tabs a{padding:6px 12px;border-radius:999px;border:1px solid var(--line);color:var(--ink);font-size:13px}.tabs a.on{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.feed .ev{display:grid;grid-template-columns:auto 1fr auto;gap:10px;padding:10px 4px;border-bottom:1px solid var(--line);align-items:start}.feed .ev:last-child{border-bottom:0}
.feed .who{font-weight:600}.feed .body{white-space:pre-wrap;word-break:break-word}.feed .sub2{color:var(--mut);font-size:12px;margin-top:2px}
.tagx{display:inline-block;font-size:11px;font-weight:600;padding:1px 6px;border-radius:6px;border:1px solid var(--line);color:var(--mut);margin-right:4px}
.tagx.ok{color:var(--green);border-color:color-mix(in srgb,var(--green) 40%,transparent)}.tagx.bad{color:var(--red);border-color:color-mix(in srgb,var(--red) 40%,transparent)}.tagx.warn{color:var(--amber);border-color:color-mix(in srgb,var(--amber) 40%,transparent)}
.ui{display:grid;grid-template-columns:minmax(260px,380px) 1fr;gap:14px;min-height:60vh}.ui .list{border:1px solid var(--line);border-radius:12px;overflow:auto;max-height:78vh}
.ui .th{display:block;padding:10px 12px;border-bottom:1px solid var(--line);color:var(--ink)}.ui .th.on{background:var(--navon)}.ui .th:hover{background:var(--navhov);opacity:1}
.ui .th .top{display:flex;gap:6px;align-items:center}.ui .th .top b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ui .th p{margin:2px 0 0;color:var(--mut);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ui .pane{border:1px solid var(--line);border-radius:12px;padding:14px;display:flex;flex-direction:column;min-width:0}
.msgs{flex:1;overflow:auto;max-height:58vh;display:flex;flex-direction:column;gap:6px;padding:4px 0 10px}
.bub{max-width:75%;padding:8px 12px;border-radius:16px;white-space:pre-wrap;word-break:break-word;font-size:14px}.bub.lead{align-self:flex-start;background:var(--navhov)}.bub.bot{align-self:flex-end;background:#3797f0;color:#fff}
.bub small{display:block;opacity:.7;font-size:11px;margin-top:2px}
.filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}.filters select{width:auto}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}.form{display:grid;gap:8px}.form label{display:grid;gap:4px;font-size:13px}
code.u{user-select:all;font-size:12px;padding:2px 6px;border-radius:6px;background:var(--navhov);word-break:break-all}
.checks{display:flex;flex-wrap:wrap;gap:6px 14px}.checks label{display:flex;gap:6px;align-items:center;font-size:13px}
@media (max-width:860px){.ui,.grid2{grid-template-columns:1fr}}
`;

async function shell(env: Env, active: FleetSection, title: string, body: string, opts: { actions?: string; script?: string; status?: number } = {}): Promise<Response> {
  const fleet = await fleetNav(env, active, null);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)} · FewChat Fleet</title>${HEAD}<style>${FLEET_CSS}${PAGE_CSS}</style></head><body class="p-fleet">
<aside class="side" aria-label="Main navigation"><a class="brand" href="/fleet"><span class="logo" aria-hidden="true">${LOGO}</span><span class="l">FewChat Fleet</span></a>
${fleet.top}${fleet.accounts}
<div class="fold"><button type="button" onclick="foldNav(this)" aria-label="Collapse navigation" aria-expanded="true" title="Collapse">${icon("fold", 20, 1.8)}</button></div>
<div class="foot"><a class="nv" href="/fleet/logout" title="Log out">${icon("logout", 24, 1.7)}<span class="l">Log out</span></a>
<button type="button" class="nv" onclick="flipTheme()" title="Switch between light and dark" aria-label="Switch between light and dark"><span class="th-d">${icon("moon", 24, 1.7)}<span class="l">Dark mode</span></span><span class="th-l">${icon("sun", 24, 1.7)}<span class="l">Light mode</span></span></button></div></aside>
<main class="m-fleet"><header class="tb"><h1>${esc(title)}</h1><div class="tb-r">${opts.actions ?? ""}</div></header>
<div class="wrap">${body}</div></main>${opts.script ?? ""}</body></html>`;
  return new Response(html, { status: opts.status ?? 200, headers: htmlHeaders });
}

const redirect = (req: Request, to: string) => Response.redirect(new URL(to, req.url).toString(), 303);

// Open fleet pages refresh when anything in any account changes: a WebSocket to LiveHub's "fleet" room, with a slow
// stamp poll as the fallback. The page swaps its [data-live] block in place (never while you're typing in it).
const LIVE_JS = `<script>(function(){var last=null,busy=false,ws=null,polled=0;
function pull(){if(busy)return;busy=true;fetch(location.href,{credentials:"same-origin"}).then(function(r){return r.ok?r.text():null}).then(function(h){busy=false;if(!h)return;
var d=new DOMParser().parseFromString(h,"text/html");document.querySelectorAll("[data-live]").forEach(function(a){var b=d.querySelector('[data-live="'+a.getAttribute("data-live")+'"]');if(b&&a.innerHTML!==b.innerHTML&&!a.contains(document.activeElement))a.innerHTML=b.innerHTML})}).catch(function(){busy=false})}
function sock(){try{ws=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/fleet/live/ws")}catch(e){ws=null;return}
ws.onmessage=function(){pull()};ws.onclose=function(){ws=null;setTimeout(sock,5000)};setInterval(function(){if(ws&&ws.readyState===1)ws.send("ping")},30000)}
function tick(){if(document.hidden)return;if(ws&&ws.readyState===1&&Date.now()-polled<60000)return;polled=Date.now();fetch("/fleet/live/stamp",{credentials:"same-origin"}).then(function(r){return r.ok?r.json():null}).then(function(j){if(!j)return;if(last!==null&&j.s!==last)pull();last=j.s}).catch(function(){})}
sock();setInterval(tick,8000);tick();document.addEventListener("visibilitychange",function(){if(!document.hidden)pull()})})();</script>`;

export async function fleetConsole(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, "") || "/fleet";

  if (p === "/fleet/login") {
    if (req.method === "POST") {
      const f = await req.formData().catch(() => null);
      const next = safeNext(String(f?.get("next") ?? ""));
      const pw = fleetPassword(env);
      if (!pw || String(f?.get("password") ?? "") !== pw) return fleetLoginPage(pw ? "Wrong password." : "Set FLEET_PASSWORD (or ADMIN_PASSWORD) first: npx wrangler secret put FLEET_PASSWORD", next);
      return new Response(null, { status: 303, headers: { Location: next, "Set-Cookie": await fleetSessionCookie(env, Date.now()) } });
    }
    if (await isFleetAdmin(req, env)) return Response.redirect(new URL(safeNext(url.searchParams.get("next")), req.url).toString(), 302);
    return fleetLoginPage(null, safeNext(url.searchParams.get("next")));
  }
  if (p === "/fleet/logout") return new Response(null, { status: 303, headers: { Location: "/fleet/login", "Set-Cookie": clearFleetCookie } });
  if (p === "/fleet/ingest") return ingest(req, env);

  if (!(await isFleetAdmin(req, env))) {
    if (req.method === "GET" && !req.headers.get("Upgrade")) return Response.redirect(`${url.origin}/fleet/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
    return new Response("login required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="fewchat-fleet"' } });
  }

  if (p === "/fleet/live/ws") return env.LIVE ? env.LIVE.get(env.LIVE.idFromName("fleet")).fetch(req) : new Response("live updates off", { status: 501 });
  if (p === "/fleet/live/stamp") return liveStamp(env);
  if (p === "/fleet") return overview(env, url);
  if (p === "/fleet/ai/test" && req.method === "POST") return aiTest(req, env);
  if (p === "/fleet/apps" && req.method === "POST") return saveApp(req, env);
  if (p === "/fleet/accounts/new") return req.method === "POST" ? createAccount(req, env) : newAccountPage(env, url);
  const acct = p.match(/^\/fleet\/accounts\/([a-z0-9-]+)\/(status|edit)$/);
  if (acct) return editAccount(req, env, acct[1], acct[2]);
  if (p === "/fleet/inbox") return inbox(env, url, null);
  const th = p.match(/^\/fleet\/inbox\/([a-z0-9-]+)\/([A-Za-z0-9:_-]{1,80})(?:\/(reply|pause|resume))?$/);
  if (th) {
    const account = await getAccount(env, th[1]);
    if (!account) return new Response("no such account", { status: 404 });
    if (th[3] && req.method === "POST") return threadAction(req, env, ctx, account, th[2], th[3]);
    return inbox(env, url, { account, sub: th[2] });
  }
  if (p === "/fleet/activity") return activity(env, url);
  if (p === "/fleet/templates") return templates(env, url);
  const tpl = p.match(/^\/fleet\/templates\/(profile|profile-delete|assign|capture|push|template-delete)$/);
  if (tpl && req.method === "POST") return templatesPost(req, env, tpl[1]);
  return new Response("Not found", { status: 404 });
}

// ---------- live ----------

async function liveStamp(env: Env): Promise<Response> {
  const r = await env.REGISTRY_DB!.prepare(
    `SELECT (SELECT MAX(id) FROM fleet_events) e, (SELECT MAX(updated_at) FROM fleet_threads) t, (SELECT group_concat(slug || unread_count || ai_enabled || token_ok || rate_limited_until) FROM accounts) a`,
  ).first<{ e: number; t: number; a: string }>();
  return Response.json({ s: `${r?.e ?? 0}:${r?.t ?? 0}:${r?.a ?? ""}` }, { headers: { "Cache-Control": "no-store" } });
}

// ---------- overview ----------

interface Today {
  account_slug: string;
  comments_matched: number;
  dms_sent: number;
  replies_received: number;
  link_clicks: number;
  ai_cost_micros: number;
  ai_tokens: number;
  send_errors: number;
}

async function overview(env: Env, url: URL): Promise<Response> {
  const now = Date.now();
  const r = env.REGISTRY_DB!;
  const [accounts, todayRows, apps, profiles] = await Promise.all([
    listAccounts(env),
    r.prepare(`SELECT * FROM fleet_daily WHERE day = ?1`).bind(today(now)).all<Today>().then((x) => x.results),
    r.prepare(`SELECT id, name, app_id, login_config_id FROM meta_apps ORDER BY id`).all<Pick<MetaApp, "id" | "name" | "app_id" | "login_config_id">>().then((x) => x.results),
    r.prepare(`SELECT id, name, model, base_url FROM ai_profiles ORDER BY name`).all<{ id: number; name: string; model: string; base_url: string }>().then((x) => x.results),
  ]);
  const t = new Map(todayRows.map((x) => [x.account_slug, x]));
  const prof = new Map(profiles.map((x) => [x.id, x.name]));
  const sum = (k: keyof Omit<Today, "account_slug">) => todayRows.reduce((a, x) => a + (x[k] || 0), 0);
  const health = accounts.map((a) => healthOf(a, now));
  const kpis = `<div class="kpis" data-live="kpis">
<div class="kpi"><b>${accounts.length}</b><span>accounts · ${health.filter((h) => h === "ok").length} OK, ${health.filter((h) => h === "error").length} need attention</span></div>
<div class="kpi"><b>${accounts.reduce((a, x) => a + x.unread_count, 0)}</b><span>unread DMs</span></div>
<div class="kpi"><b>${sum("comments_matched")}</b><span>comments matched today</span></div>
<div class="kpi"><b>${sum("dms_sent")}</b><span>DMs sent today</span></div>
<div class="kpi"><b>${sum("replies_received")}</b><span>replies received today</span></div>
<div class="kpi"><b>${sum("link_clicks")}</b><span>link clicks today</span></div>
<div class="kpi"><b>${sum("send_errors")}</b><span>send errors today</span></div>
<div class="kpi"><b>${usd(sum("ai_cost_micros"))}</b><span>AI spend today (${sum("ai_tokens").toLocaleString("en-US")} tokens)</span></div></div>`;
  const rows = accounts
    .map((a, i) => {
      const d = t.get(a.slug);
      const h = health[i];
      const base = baseOf(a.slug);
      return `<tr><td><a class="acc" href="${base}/admin/dashboard"><i class="dot ${h}"></i>@${esc(a.handle)} <small>${esc(a.slug)} · ${esc(a.db_binding)}</small></a></td>
<td>${a.token_ok ? '<span class="tagx ok">connected</span>' : `<a class="tagx bad" href="${base}/auth/start">connect</a>`}${a.rate_limited_until > now ? `<span class="tagx warn" title="Meta rate-limit hold">held ${ago(now - (a.rate_limited_until - now))}</span>` : ""}${a.status !== "active" ? '<span class="tagx">paused</span>' : ""}</td>
<td><small>webhook ${ago(a.last_webhook_at, now)}<br>cron ${ago(a.last_cron_at, now)}</small></td>
<td class="n">${a.unread_count ? `<a href="/fleet/inbox?account=${esc(a.slug)}&show=unread"><b>${a.unread_count}</b></a>` : "0"}</td>
<td><em class="pill${a.ai_enabled ? " on" : ""}">AI</em> <small>${esc(a.ai_profile_id ? (prof.get(a.ai_profile_id) ?? "?") : "default")}</small></td>
<td class="n">${d?.comments_matched ?? 0}</td><td class="n">${d?.dms_sent ?? 0}</td><td class="n">${d?.replies_received ?? 0}</td><td class="n">${d?.link_clicks ?? 0}</td><td class="n">${d?.send_errors ? `<span style="color:var(--red)">${d.send_errors}</span>` : 0}</td><td class="n">${usd(d?.ai_cost_micros ?? 0)}</td>
<td>${a.last_error && a.last_error_at && now - a.last_error_at < DAY_MS ? `<small title="${esc(a.last_error)}" style="color:var(--red)">${esc(a.last_error.slice(0, 60))}</small>` : ""}</td>
<td style="white-space:nowrap"><a class="btn2" href="/fleet/accounts/${esc(a.slug)}/edit">Edit</a></td></tr>`;
    })
    .join("");
  const table = accounts.length
    ? `<div class="card scroll" data-live="table"><table class="ft"><thead><tr><th>Account</th><th>Status</th><th>Last seen</th><th>Unread</th><th>AI</th><th>Comments</th><th>DMs sent</th><th>Replies</th><th>Clicks</th><th>Errors</th><th>AI $</th><th>Last error</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<div class="card"><h2>No accounts yet</h2><p class="note">Run <code>node scripts/add-account.mjs --registry-init</code> once, then <code>node scripts/add-account.mjs acct-01 --handle yourhandle --app app1</code> for each account, or <a href="/fleet/accounts/new">register one here</a> once its database exists.</p></div>`;
  const ai = aiProfile(env);
  const appsCard = `<div class="card"><h2>Meta apps</h2><p class="note">Each app's webhook goes to its own URL. In the App Dashboard: Webhooks → Callback URL, and the OAuth redirect URI every app shares.</p>
${apps.length ? apps.map((a) => `<div class="row"><div><b>${esc(a.name)}</b> <small class="note">${esc(a.id)} · app ${esc(a.app_id)}${a.login_config_id ? " · Unified login" : ""}</small><div class="sub2">Webhook <code class="u">${esc(url.origin)}/meta/${esc(a.id)}</code><br>Deauthorize <code class="u">${esc(url.origin)}/meta/${esc(a.id)}/deauthorize</code> · Data deletion <code class="u">${esc(url.origin)}/meta/${esc(a.id)}/data-deletion</code></div></div></div>`).join("") : '<p class="note">None yet: add one below or with the script.</p>'}
<div class="sub2" style="margin-top:8px">OAuth redirect URI (all apps): <code class="u">${esc(url.origin)}/auth/callback</code></div>
<details style="margin-top:10px"><summary>Add a Meta app</summary>${appForm()}</details></div>`;
  const aiCard = `<div class="card"><h2>AI</h2><p class="note">Every account answers through <code class="u">${esc(ai.base_url)}</code> with <b>${esc(ai.model)}</b> unless its AI profile says otherwise (Master Flows). ${/127\.0\.0\.1|localhost|\.ts\.net|\/\/100\./.test(ai.base_url) ? '<b style="color:var(--amber)">That address is only reachable from your own machine or tailnet: a deployed Worker needs a public URL (docs/FLEET.md, "AI through OpenCodex").</b>' : ""}</p>
<form method="post" action="/fleet/ai/test" class="filters"><select name="profile"><option value="">Default (vars)</option>${profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select><button>Test the AI</button></form>
${url.searchParams.get("ai") ? `<p class="note">${esc(url.searchParams.get("ai"))}</p>` : ""}</div>`;
  return shell(env, "overview", "Fleet", `${kpis}${table}<div class="grid2">${appsCard}${aiCard}</div>`, {
    actions: `<a class="btn2" href="/fleet/accounts/new">${icon("plus", 16, 2)} Add Account</a>`,
    script: LIVE_JS,
  });
}

function appForm(): string {
  return `<form method="post" action="/fleet/apps" class="form" style="margin-top:8px">
<label>Short id (used in the webhook URL)<input name="id" required pattern="[A-Za-z0-9_-]{1,40}" placeholder="app1"></label>
<label>Name<input name="name" required placeholder="Meta app 1"></label>
<label>Meta app id<input name="app_id" required inputmode="numeric"></label>
<label>App secret<input name="app_secret" required type="password" autocomplete="off"></label>
<label>Webhook verify token<input name="verify_token" required></label>
<label>Unified login configuration id (optional)<input name="login_config_id"></label>
<button>Save app</button></form>`;
}

async function saveApp(req: Request, env: Env): Promise<Response> {
  const f = await req.formData();
  const g = (k: string) => String(f.get(k) ?? "").trim();
  if (!env.FLEET_KEY) return redirect(req, `/fleet?ai=${encodeURIComponent("Set FLEET_KEY first (npx wrangler secret put FLEET_KEY): app secrets are stored encrypted with it.")}`);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(g("id")) || !g("app_id") || !g("app_secret") || !g("verify_token")) return redirect(req, `/fleet?ai=${encodeURIComponent("Meta app not saved: id, app id, secret and verify token are required.")}`);
  await env
    .REGISTRY_DB!.prepare(
      `INSERT INTO meta_apps (id, name, app_id, app_secret_enc, verify_token, login_config_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, app_id = excluded.app_id, app_secret_enc = excluded.app_secret_enc, verify_token = excluded.verify_token, login_config_id = excluded.login_config_id`,
    )
    .bind(g("id"), g("name") || g("id"), g("app_id"), await encryptSecret(env.FLEET_KEY, g("app_secret")), g("verify_token"), g("login_config_id") || null, Date.now())
    .run();
  return redirect(req, "/fleet");
}

async function aiTest(req: Request, env: Env): Promise<Response> {
  const f = await req.formData();
  const id = Number(f.get("profile") ?? "") || null;
  const profile = id ? await env.REGISTRY_DB!.prepare(`SELECT id, name, prompt_text, knowledge_text, model, base_url FROM ai_profiles WHERE id = ?1`).bind(id).first() : null;
  const e: AiEnv = { ...env, AI_PROFILE: profile as AiEnv["AI_PROFILE"] };
  const p = aiProfile(e);
  const t0 = Date.now();
  let msg: string;
  try {
    const r = await chat(e, { model: p.model, messages: [{ role: "user", content: "Reply with exactly: OK" }], max_completion_tokens: 20 });
    msg = `✓ ${p.model} at ${p.base_url} answered "${replyText(r).trim().slice(0, 40)}" in ${Date.now() - t0} ms.`;
  } catch (err) {
    msg = `✗ ${p.model} at ${p.base_url}: ${String(err).slice(0, 240)}`;
  }
  return redirect(req, `/fleet?ai=${encodeURIComponent(msg)}`);
}

// ---------- accounts ----------

function dbBindings(env: Env): string[] {
  return Object.keys(env)
    .filter((k) => /^DB_\d{2,}$/.test(k) && typeof (env as unknown as Record<string, { prepare?: unknown }>)[k]?.prepare === "function")
    .sort();
}

async function newAccountPage(env: Env, url: URL, error: string | null = null): Promise<Response> {
  const r = env.REGISTRY_DB!;
  const [accounts, apps, profiles] = await Promise.all([
    listAccounts(env),
    r.prepare(`SELECT id, name FROM meta_apps ORDER BY id`).all<{ id: string; name: string }>().then((x) => x.results),
    r.prepare(`SELECT id, name FROM ai_profiles ORDER BY name`).all<{ id: number; name: string }>().then((x) => x.results),
  ]);
  const used = new Set(accounts.map((a) => a.db_binding));
  const free = dbBindings(env).filter((b) => !used.has(b));
  const next = `acct-${String(accounts.length + 1).padStart(2, "0")}`;
  const body = `${error ? `<div class="card" style="border-color:var(--red)"><b>${esc(error)}</b></div>` : ""}
<div class="grid2"><div class="card"><h2>Register an account</h2>
${free.length ? "" : '<p class="note"><b>No free database binding.</b> Each account needs its own D1 database bound as DB_NN: run <code>node scripts/add-account.mjs</code> (it creates the database, applies schema.sql + migrations, adds the binding, deploys and registers the account in one go).</p>'}
<form method="post" action="/fleet/accounts/new" class="form">
<label>Slug (the console lives at /a/&lt;slug&gt;)<input name="slug" required pattern="[a-z0-9][a-z0-9-]{0,39}" value="${esc(url.searchParams.get("slug") ?? next)}"></label>
<label>Instagram handle (no @)<input name="handle" required></label>
<label>Database binding<select name="db_binding" required>${free.map((b) => `<option>${esc(b)}</option>`).join("") || "<option value=''>none free</option>"}</select></label>
<label>Meta app<select name="meta_app_id" required>${apps.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.id)})</option>`).join("") || "<option value=''>add one on the Fleet page first</option>"}</select></label>
<label>Link ({{SKOOL_LINK}} in replies, optional)<input name="link_url" type="url"></label>
<label>AI profile<select name="ai_profile_id"><option value="">Default</option>${profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select></label>
<button ${free.length && apps.length ? "" : "disabled"}>Register</button></form></div>
<div class="card"><h2>Then</h2><ol class="note"><li>Open the account's console and click <b>Connect Instagram</b> (<code>/a/&lt;slug&gt;/auth/start</code>).</li>
<li>Its Meta app's webhook URL is on the Fleet page; subscribe to <i>messages, messaging_postbacks, message_reactions, messaging_seen, comments</i>.</li>
<li>The account database must already have FewChat's schema: the script applies <code>schema.sql</code> and <code>migrations/*.sql</code>.</li></ol></div></div>`;
  return shell(env, "overview", "Add Account", body, { status: error ? 400 : 200 });
}

async function createAccount(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const f = await req.formData();
  const g = (k: string) => String(f.get(k) ?? "").trim();
  const slug = g("slug").toLowerCase();
  const handle = g("handle").replace(/^@/, "");
  if (!SLUG_RE.test(slug)) return newAccountPage(env, url, "The slug may use a-z, 0-9 and dashes.");
  if (!handle) return newAccountPage(env, url, "The Instagram handle is required.");
  if (!dbBindings(env).includes(g("db_binding"))) return newAccountPage(env, url, `No D1 binding named ${g("db_binding")} on this Worker.`);
  // The database must be a FewChat database already (schema applied): a quick check before it takes traffic.
  const ok = await (env as unknown as Record<string, D1Database>)[g("db_binding")]
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'leads'`)
    .first()
    .catch(() => null);
  if (!ok) return newAccountPage(env, url, `${g("db_binding")} has no FewChat tables yet: apply schema.sql and migrations/*.sql (scripts/add-account.mjs does).`);
  try {
    await env
      .REGISTRY_DB!.prepare(
        `INSERT INTO accounts (slug, handle, db_binding, meta_app_id, link_url, ai_profile_id, status, sort, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', (SELECT COALESCE(MAX(sort), 0) + 1 FROM accounts), ?7)`,
      )
      .bind(slug, handle, g("db_binding"), g("meta_app_id"), g("link_url") || null, Number(g("ai_profile_id")) || null, Date.now())
      .run();
  } catch (e) {
    return newAccountPage(env, url, `Not registered: ${String(e).slice(0, 200)}`);
  }
  return redirect(req, `${baseOf(slug)}/admin/dashboard`);
}

async function editAccount(req: Request, env: Env, slug: string, what: string): Promise<Response> {
  const a = await getAccount(env, slug);
  if (!a) return new Response("no such account", { status: 404 });
  const r = env.REGISTRY_DB!;
  if (req.method === "POST") {
    const f = await req.formData();
    const g = (k: string) => String(f.get(k) ?? "").trim();
    if (what === "status") {
      await r.prepare(`UPDATE accounts SET status = ?2 WHERE slug = ?1`).bind(slug, a.status === "active" ? "paused" : "active").run();
    } else {
      await r
        .prepare(`UPDATE accounts SET handle = ?2, link_url = ?3, ai_profile_id = ?4, meta_app_id = ?5, sort = ?6 WHERE slug = ?1`)
        .bind(slug, g("handle").replace(/^@/, "") || a.handle, g("link_url") || null, Number(g("ai_profile_id")) || null, g("meta_app_id") || a.meta_app_id, Number(g("sort")) || 0)
        .run();
    }
    return redirect(req, "/fleet");
  }
  const [apps, profiles] = await Promise.all([
    r.prepare(`SELECT id, name FROM meta_apps ORDER BY id`).all<{ id: string; name: string }>().then((x) => x.results),
    r.prepare(`SELECT id, name FROM ai_profiles ORDER BY name`).all<{ id: number; name: string }>().then((x) => x.results),
  ]);
  const body = `<div class="grid2"><div class="card"><h2>@${esc(a.handle)} <small class="note">${esc(a.slug)} · ${esc(a.db_binding)}</small></h2>
<form method="post" action="/fleet/accounts/${esc(slug)}/edit" class="form">
<label>Instagram handle<input name="handle" value="${esc(a.handle)}"></label>
<label>Meta app<select name="meta_app_id">${apps.map((x) => `<option value="${esc(x.id)}"${x.id === a.meta_app_id ? " selected" : ""}>${esc(x.name)} (${esc(x.id)})</option>`).join("")}</select></label>
<label>Link ({{SKOOL_LINK}})<input name="link_url" value="${esc(a.link_url ?? "")}"></label>
<label>AI profile<select name="ai_profile_id"><option value="">Default</option>${profiles.map((p) => `<option value="${p.id}"${p.id === a.ai_profile_id ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
<label>Sidebar order<input name="sort" type="number" value="${a.sort}"></label>
<button>Save</button></form></div>
<div class="card"><h2>Connection</h2><p class="note">Instagram: ${a.token_ok ? "connected" : "not connected"} · account id ${esc(a.ig_user_id ?? "unknown")}</p>
<p><a class="btn2" href="${baseOf(slug)}/auth/start">Connect / reconnect Instagram</a> <a class="btn2" href="${baseOf(slug)}/admin/dashboard">Open console</a></p>
<form method="post" action="/fleet/accounts/${esc(slug)}/status"><button class="ghost">${a.status === "active" ? "Pause account (webhooks dropped, cron skips it)" : "Resume account"}</button></form></div></div>`;
  return shell(env, "overview", `Edit @${a.handle}`, body);
}

// ---------- unified inbox ----------

interface ThreadRow {
  account_slug: string;
  subscriber_id: string;
  username: string | null;
  last_message: string | null;
  last_role: string | null;
  unread: number;
  needs_handoff: number;
  ai_enabled: number;
  updated_at: number;
  handle: string | null;
}

async function inbox(env: Env, url: URL, open: { account: Account; sub: string } | null): Promise<Response> {
  const account = url.searchParams.get("account") ?? "";
  const show = url.searchParams.get("show") ?? "all";
  const where = [`1 = 1`];
  const binds: unknown[] = [];
  if (account && SLUG_RE.test(account)) {
    binds.push(account);
    where.push(`t.account_slug = ?${binds.length}`);
  }
  if (show === "unread") where.push(`t.unread > 0`);
  if (show === "handoff") where.push(`t.needs_handoff = 1`);
  if (show === "ai") where.push(`t.ai_enabled = 1`);
  const [accounts, { results }] = await Promise.all([
    listAccounts(env),
    env
      .REGISTRY_DB!.prepare(`SELECT t.*, a.handle FROM fleet_threads t LEFT JOIN accounts a ON a.slug = t.account_slug WHERE ${where.join(" AND ")} ORDER BY t.updated_at DESC LIMIT 150`)
      .bind(...binds)
      .all<ThreadRow>(),
  ]);
  const qs = url.search;
  const list = results
    .map((t) => {
      const on = open && open.account.slug === t.account_slug && open.sub === t.subscriber_id;
      return `<a class="th${on ? " on" : ""}" href="/fleet/inbox/${esc(t.account_slug)}/${esc(t.subscriber_id)}${esc(qs)}"><div class="top"><b>${esc(t.username ? `@${t.username}` : t.subscriber_id)}</b>${t.unread ? `<span class="tagx bad">${t.unread}</span>` : ""}${t.needs_handoff ? '<span class="tagx warn">handoff</span>' : ""}<em class="pill${t.ai_enabled ? " on" : ""}">AI</em></div>
<p><span class="tagx">@${esc(t.handle ?? t.account_slug)}</span>${t.last_role === "bot" ? "You: " : ""}${esc(t.last_message ?? "")}</p><p>${time(t.updated_at)}</p></a>`;
    })
    .join("");
  const filters = `<form class="filters" method="get" action="/fleet/inbox"><select name="account" onchange="this.form.submit()"><option value="">All accounts</option>${accounts.map((a) => `<option value="${esc(a.slug)}"${a.slug === account ? " selected" : ""}>@${esc(a.handle)}</option>`).join("")}</select>
<select name="show" onchange="this.form.submit()">${[
    ["all", "All threads"],
    ["unread", "Unread"],
    ["handoff", "Needs handoff"],
    ["ai", "AI active"],
  ]
    .map(([v, l]) => `<option value="${v}"${v === show ? " selected" : ""}>${l}</option>`)
    .join("")}</select><noscript><button>Filter</button></noscript></form>`;
  const pane = open ? await threadPane(env, open.account, open.sub, url) : `<div class="pane"><p class="note">Pick a conversation. Replies go out from that account, and pause its AI for the thread so it doesn't talk over you.</p></div>`;
  return shell(env, "inbox", "Unified Inbox", `${filters}<div class="ui"><div class="list" data-live="list">${list || '<p class="note" style="padding:12px">Nothing here yet. Threads show up as DMs arrive or go out.</p>'}</div>${pane}</div>`, { script: LIVE_JS });
}

async function threadPane(env: Env, account: Account, sub: string, url: URL): Promise<string> {
  return withAccount(env, account, async (e) => {
    const lead = await db.getLead(e.DB, sub);
    if (!lead) return `<div class="pane"><p class="note">That thread isn't in @${esc(account.handle)}'s database.</p></div>`;
    await noteRead(sub);
    const { results } = await e.DB.prepare(`SELECT * FROM (SELECT id, role, text, created_at FROM messages WHERE subscriber_id = ?1 ORDER BY id DESC LIMIT 60) ORDER BY id`)
      .bind(sub)
      .all<{ id: number; role: "lead" | "bot"; text: string; created_at: number }>();
    const msgs = results.map((m) => `<div class="bub ${m.role}">${esc(m.text)}<small>${time(m.created_at)}</small></div>`).join("");
    const base = `/fleet/inbox/${esc(account.slug)}/${esc(sub)}`;
    const qs = esc(url.search);
    const note = url.searchParams.get("msg");
    const paused = lead.status === "paused";
    return `<div class="pane"><div class="head" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>${esc(lead.username ? `@${lead.username}` : lead.first_name ?? sub)}</b><span class="tagx">via @${esc(account.handle)}</span><span class="tagx ${paused ? "warn" : "ok"}">${paused ? `AI paused${lead.paused_reason ? ` (${esc(lead.paused_reason)})` : ""}` : `AI ${lead.ai_on ? "on" : "follows the account switch"}`}</span>
<span style="flex:1"></span><form method="post" action="${base}/${paused ? "resume" : "pause"}${qs}"><button class="ghost">${paused ? "Resume AI" : "Pause AI"}</button></form><a class="btn2" href="${baseOf(account.slug)}/admin/inbox/${esc(sub)}">Open in account</a></div>
${note ? `<p class="note" style="color:var(--red)">${esc(note)}</p>` : ""}
<div class="msgs" data-live="msgs">${msgs || '<p class="note">No messages.</p>'}</div>
<form method="post" action="${base}/reply${qs}" class="form"><textarea name="text" rows="3" required placeholder="Reply as @${esc(account.handle)}…"></textarea>
<div class="filters"><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="pause" value="1" checked> Pause the AI in this thread</label><span style="flex:1"></span><button>Send</button></div></form>
<script>(function(){var m=document.querySelector(".msgs");if(m)m.scrollTop=m.scrollHeight})()</script></div>`;
  });
}

async function threadAction(req: Request, env: Env, ctx: ExecutionContext, account: Account, sub: string, action: string): Promise<Response> {
  void ctx;
  const url = new URL(req.url);
  const back = `/fleet/inbox/${account.slug}/${sub}`;
  const qs = new URLSearchParams(url.search);
  qs.delete("msg");
  const f = await req.formData();
  const err = await withAccount(env, account, async (e0) => {
    await login(e0);
    const e = await withSettings(e0);
    const lead = await db.getLead(e.DB, sub);
    if (!lead) return "That thread is gone.";
    if (action === "pause" || action === "resume") {
      await db.setLeadStatus(e.DB, sub, action === "pause" ? "paused" : "active");
      await noteThreadAi(sub, action === "resume");
      return null;
    }
    const text = String(f.get("text") ?? "").trim();
    if (!text) return null;
    const failed = await withSource("manual", () => manualReply(e, lead, [text], Date.now()));
    if (failed) return failed;
    if (f.get("pause")) {
      await db.setLeadStatus(e.DB, sub, "paused", "manual_reply");
      await noteThreadAi(sub, false);
    }
    return null;
  });
  if (err) qs.set("msg", err);
  return redirect(req, `${back}${qs.toString() ? `?${qs}` : ""}`);
}

// ---------- live activity ----------

interface EventRow {
  id: number;
  account_slug: string;
  kind: EventKind;
  source: string | null;
  subscriber_id: string | null;
  actor_username: string | null;
  trigger_keyword: string | null;
  body: string | null;
  status: string | null;
  error: string | null;
  ref: string | null;
  created_at: number;
  handle: string | null;
  reply_body?: string | null;
  reply_status?: string | null;
}

const STATUS_TAG: Record<string, string> = { sent: "ok", queued: "warn", new: "", repeat: "", ignored: "", failed: "bad" };

async function activity(env: Env, url: URL): Promise<Response> {
  const now = Date.now();
  const tab = (["comments", "sent", "errors"] as const).find((t) => t === url.searchParams.get("tab")) ?? "comments";
  const account = url.searchParams.get("account") ?? "";
  const source = url.searchParams.get("source") ?? "";
  const binds: unknown[] = [];
  const and: string[] = [];
  if (account && SLUG_RE.test(account)) {
    binds.push(account);
    and.push(`e.account_slug = ?${binds.length}`);
  }
  let sql: string;
  if (tab === "comments") {
    sql = `SELECT e.*, a.handle,
             (SELECT body FROM fleet_events r WHERE r.kind = 'public_reply' AND r.account_slug = e.account_slug AND r.ref = e.ref ORDER BY r.id DESC LIMIT 1) AS reply_body,
             (SELECT status FROM fleet_events r WHERE r.kind = 'public_reply' AND r.account_slug = e.account_slug AND r.ref = e.ref ORDER BY r.id DESC LIMIT 1) AS reply_status
           FROM fleet_events e LEFT JOIN accounts a ON a.slug = e.account_slug WHERE e.kind = 'comment'`;
  } else if (tab === "sent") {
    if (source) {
      binds.push(source);
      and.push(`e.source = ?${binds.length}`);
    }
    sql = `SELECT e.*, a.handle FROM fleet_events e LEFT JOIN accounts a ON a.slug = e.account_slug WHERE e.kind = 'dm_out'`;
  } else {
    sql = `SELECT e.*, a.handle FROM fleet_events e LEFT JOIN accounts a ON a.slug = e.account_slug WHERE (e.kind IN ('error', 'rate_limit') OR (e.kind = 'dm_out' AND e.status = 'failed') OR (e.kind = 'comment' AND e.status = 'failed'))`;
  }
  const [accounts, { results }] = await Promise.all([
    listAccounts(env),
    env
      .REGISTRY_DB!.prepare(`${sql}${and.length ? ` AND ${and.join(" AND ")}` : ""} ORDER BY e.created_at DESC LIMIT 200`)
      .bind(...binds)
      .all<EventRow>(),
  ]);
  const holds = accounts.filter((a) => a.rate_limited_until > now);
  const who = (e: EventRow) => `<span class="tagx">@${esc(e.handle ?? e.account_slug)}</span>`;
  const user = (e: EventRow) => esc(e.actor_username ? `@${e.actor_username}` : (e.subscriber_id ?? "someone"));
  const row = (e: EventRow) => {
    if (tab === "comments") {
      return `<div class="ev"><div>${who(e)}</div><div><div><span class="who">${user(e)}</span>${e.trigger_keyword ? ` <span class="tagx">${esc(e.trigger_keyword)}</span>` : ""} <span class="tagx ${STATUS_TAG[e.status ?? ""] ?? ""}">${esc(e.status ?? "")}</span></div>
<div class="body">${esc(e.body ?? "")}</div>${e.reply_body ? `<div class="sub2">↳ public reply${e.reply_status === "failed" ? " (failed)" : ""}: ${esc(e.reply_body)}</div>` : ""}${e.error ? `<div class="sub2" style="color:var(--red)">${esc(e.error)}</div>` : ""}</div><div class="sub2">${time(e.created_at)}</div></div>`;
    }
    const kind = e.kind === "dm_out" ? `<span class="tagx ${e.status === "failed" ? "bad" : "ok"}">${esc(e.source ?? "dm")}</span>` : `<span class="tagx ${e.kind === "rate_limit" ? "warn" : "bad"}">${esc(e.kind.replace("_", " "))}</span>`;
    return `<div class="ev"><div>${who(e)}</div><div><div>${kind} <span class="who">${user(e)}</span></div><div class="body">${esc(e.body ?? "")}</div>${e.error ? `<div class="sub2" style="color:var(--red)">${esc(e.error)}</div>` : ""}</div><div class="sub2">${time(e.created_at)}</div></div>`;
  };
  const tabLink = (t: string, label: string) => `<a class="${t === tab ? "on" : ""}" href="/fleet/activity?tab=${t}${account ? `&account=${esc(account)}` : ""}">${label}</a>`;
  const filters = `<form class="filters" method="get" action="/fleet/activity"><input type="hidden" name="tab" value="${tab}"><select name="account" onchange="this.form.submit()"><option value="">All accounts</option>${accounts.map((a) => `<option value="${esc(a.slug)}"${a.slug === account ? " selected" : ""}>@${esc(a.handle)}</option>`).join("")}</select>
${tab === "sent" ? `<select name="source" onchange="this.form.submit()"><option value="">Every source</option>${["ai", "flow", "comment_dm", "broadcast", "manual", "instagram_app", "other"].map((s) => `<option${s === source ? " selected" : ""}>${s}</option>`).join("")}</select>` : ""}<noscript><button>Filter</button></noscript></form>`;
  const holdsCard = holds.length
    ? `<div class="card" style="border-color:var(--amber)"><b>Meta rate-limit holds</b>${holds.map((a) => `<div class="row"><span>@${esc(a.handle)}</span><span class="note">until ${new Date(a.rate_limited_until).toISOString().slice(11, 16)} UTC</span></div>`).join("")}</div>`
    : "";
  const body = `<div class="tabs">${tabLink("comments", "Comments")}${tabLink("sent", "Sent")}${tabLink("errors", "Errors")}</div>${filters}<div data-live="holds">${holdsCard}</div>
<div class="card feed" data-live="feed">${results.map(row).join("") || '<p class="note">Nothing yet.</p>'}</div>`;
  return shell(env, "activity", "Live Activity", body, { script: LIVE_JS });
}

// ---------- master flows: AI profiles + flow templates ----------

interface ProfileRow {
  id: number;
  name: string;
  prompt_text: string;
  knowledge_text: string;
  model: string;
  base_url: string;
  updated_at: number;
}

async function templates(env: Env, url: URL): Promise<Response> {
  const r = env.REGISTRY_DB!;
  const [accounts, profiles, tpls] = await Promise.all([
    listAccounts(env),
    r.prepare(`SELECT * FROM ai_profiles ORDER BY name`).all<ProfileRow>().then((x) => x.results),
    r.prepare(`SELECT id, name, source_slug, source_trigger_id, created_at FROM flow_templates ORDER BY id DESC LIMIT 50`).all<{ id: number; name: string; source_slug: string; source_trigger_id: number; created_at: number }>().then((x) => x.results),
  ]);
  const editId = Number(url.searchParams.get("profile") ?? "") || null;
  const edit = profiles.find((p) => p.id === editId) ?? null;
  const msg = url.searchParams.get("msg");
  const checks = (name: string, pick: (a: Account) => boolean = () => false) =>
    `<div class="checks">${accounts.map((a) => `<label><input type="checkbox" name="${name}" value="${esc(a.slug)}"${pick(a) ? " checked" : ""}> @${esc(a.handle)}</label>`).join("") || '<span class="note">No accounts yet.</span>'}</div>`;
  const ai = aiProfile(env);
  const profileList = profiles
    .map(
      (p) => `<div class="row"><div><b>${esc(p.name)}</b> <small class="note">${esc(p.model || `default (${ai.model})`)}${p.base_url ? ` · ${esc(p.base_url)}` : ""} · used by ${accounts.filter((a) => a.ai_profile_id === p.id).length}</small></div>
<div style="display:flex;gap:6px"><a class="btn2" href="/fleet/templates?profile=${p.id}">Edit</a><form method="post" action="/fleet/templates/profile-delete"><input type="hidden" name="id" value="${p.id}"><button class="ghost" onclick="return confirm('Delete this profile? Its accounts go back to the default.')">Delete</button></form></div></div>`,
    )
    .join("");
  const profileForm = `<form method="post" action="/fleet/templates/profile" class="form"><input type="hidden" name="id" value="${edit?.id ?? ""}">
<label>Name<input name="name" required value="${esc(edit?.name ?? "")}"></label>
<div class="grid2"><label>Model (empty = ${esc(ai.model)})<input name="model" value="${esc(edit?.model ?? "")}" placeholder="gpt-6-luna--fast"></label>
<label>Base URL (empty = ${esc(ai.base_url)})<input name="base_url" value="${esc(edit?.base_url ?? "")}" placeholder="https://opencodex.example.com/v1"></label></div>
<label>System prompt (empty = src/prompt.ts)<textarea name="prompt_text" rows="10">${esc(edit?.prompt_text ?? "")}</textarea></label>
<label>Knowledge (empty = src/knowledge.ts)<textarea name="knowledge_text" rows="8">${esc(edit?.knowledge_text ?? "")}</textarea></label>
<b style="font-size:13px">Use for</b>${checks("accounts", (a) => Boolean(edit && a.ai_profile_id === edit.id))}
<div><button>${edit ? "Save profile" : "Create profile"}</button>${edit ? ' <a class="btn2" href="/fleet/templates">New</a>' : ""}</div></form>`;

  // Flows: pick a source account, capture one of its automations as a template, push templates into other accounts.
  const src = accounts.find((a) => a.slug === url.searchParams.get("source")) ?? null;
  let flowsOfSource = "";
  if (src) {
    const { results } = await accountDb(env, src)
      .prepare(`SELECT id, name, keyword, source, enabled, published_at FROM triggers WHERE deleted_at IS NULL ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 100`)
      .all<{ id: number; name: string | null; keyword: string; source: string; enabled: number; published_at: number | null }>()
      .catch(() => ({ results: [] as { id: number; name: string | null; keyword: string; source: string; enabled: number; published_at: number | null }[] }));
    flowsOfSource = `<form method="post" action="/fleet/templates/capture" class="form"><input type="hidden" name="source" value="${esc(src.slug)}">
<label>Automation in @${esc(src.handle)}<select name="trigger_id" required>${results.map((t) => `<option value="${t.id}">${esc(t.name || t.keyword)} · ${esc(t.source)}${t.enabled ? "" : " (off)"}</option>`).join("")}</select></label>
<label>Template name (optional)<input name="name"></label>
<b style="font-size:13px">Also push it straight to</b>${checks("targets", (a) => a.slug !== src.slug && false)}
<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="publish" value="1"> Publish in the targets (otherwise it lands as a draft to review)</label>
<button ${results.length ? "" : "disabled"}>Capture${accounts.length > 1 ? " & push" : ""}</button></form>`;
  }
  const tplList = tpls
    .map(
      (t) => `<details class="row" style="display:block"><summary><b>${esc(t.name)}</b> <small class="note">from ${esc(t.source_slug)} #${t.source_trigger_id} · ${time(t.created_at)}</small></summary>
<form method="post" action="/fleet/templates/push" class="form" style="margin-top:8px"><input type="hidden" name="template_id" value="${t.id}">${checks("targets")}
<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="publish" value="1"> Publish (otherwise a draft)</label><div style="display:flex;gap:6px"><button>Push to selected</button></div></form>
<form method="post" action="/fleet/templates/template-delete" style="margin-top:6px"><input type="hidden" name="id" value="${t.id}"><button class="ghost">Delete template</button></form></details>`,
    )
    .join("");
  const body = `${msg ? `<div class="card"><b>${esc(msg)}</b></div>` : ""}<div class="grid2">
<div class="card"><h2>AI profiles</h2><p class="note">One prompt + knowledge + model per niche, assigned to as many accounts as you like. An account without one uses src/prompt.ts, src/knowledge.ts and the OPENAI_* vars.</p>${profileList || '<p class="note">None yet.</p>'}<h2 style="margin-top:16px">${edit ? `Edit “${esc(edit.name)}”` : "New profile"}</h2>${profileForm}</div>
<div class="card"><h2>Flows</h2><p class="note">Copy an automation built in one account into others. Post-specific comment triggers become "any post" (posts differ per account) and land <b>off, as drafts</b> unless you tick Publish, which only goes through when the flow validates and no DM keyword clashes.</p>
<form method="get" action="/fleet/templates" class="filters"><select name="source" onchange="this.form.submit()"><option value="">Source account…</option>${accounts.map((a) => `<option value="${esc(a.slug)}"${a.slug === src?.slug ? " selected" : ""}>@${esc(a.handle)}</option>`).join("")}</select><noscript><button>Load</button></noscript></form>
${flowsOfSource}<h2 style="margin-top:16px">Templates</h2>${tplList || '<p class="note">None captured yet.</p>'}</div></div>`;
  return shell(env, "templates", "Master Flows", body);
}

const formList = (f: FormData, k: string) => f.getAll(k).map(String).filter((s) => SLUG_RE.test(s));

async function templatesPost(req: Request, env: Env, what: string): Promise<Response> {
  const r = env.REGISTRY_DB!;
  const f = await req.formData();
  const g = (k: string) => String(f.get(k) ?? "").trim();
  const now = Date.now();
  const back = (msg?: string, extra = "") => redirect(req, `/fleet/templates?${msg ? `msg=${encodeURIComponent(msg)}` : ""}${extra}`);
  if (what === "profile") {
    if (!g("name")) return back("A profile needs a name.");
    let id = Number(g("id")) || null;
    if (id) {
      await r.prepare(`UPDATE ai_profiles SET name = ?2, prompt_text = ?3, knowledge_text = ?4, model = ?5, base_url = ?6, updated_at = ?7 WHERE id = ?1`).bind(id, g("name"), String(f.get("prompt_text") ?? ""), String(f.get("knowledge_text") ?? ""), g("model"), g("base_url").replace(/\/+$/, ""), now).run();
    } else {
      id = (await r.prepare(`INSERT INTO ai_profiles (name, prompt_text, knowledge_text, model, base_url, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id`).bind(g("name"), String(f.get("prompt_text") ?? ""), String(f.get("knowledge_text") ?? ""), g("model"), g("base_url").replace(/\/+$/, ""), now).first<{ id: number }>())!.id;
    }
    const picked = formList(f, "accounts");
    await r.batch([
      r.prepare(`UPDATE accounts SET ai_profile_id = NULL WHERE ai_profile_id = ?1 AND slug NOT IN (SELECT value FROM json_each(?2))`).bind(id, JSON.stringify(picked)),
      r.prepare(`UPDATE accounts SET ai_profile_id = ?1 WHERE slug IN (SELECT value FROM json_each(?2))`).bind(id, JSON.stringify(picked)),
    ]);
    return back("Profile saved.", `&profile=${id}`);
  }
  if (what === "profile-delete") {
    const id = Number(g("id"));
    await r.batch([r.prepare(`UPDATE accounts SET ai_profile_id = NULL WHERE ai_profile_id = ?1`).bind(id), r.prepare(`DELETE FROM ai_profiles WHERE id = ?1`).bind(id)]);
    return back("Profile deleted.");
  }
  if (what === "template-delete") {
    await r.prepare(`DELETE FROM flow_templates WHERE id = ?1`).bind(Number(g("id"))).run();
    return back("Template deleted.");
  }
  if (what === "capture") {
    const src = await getAccount(env, g("source"));
    if (!src) return back("Unknown source account.");
    const d = accountDb(env, src);
    const t = await d.prepare(`SELECT * FROM triggers WHERE id = ?1`).bind(Number(g("trigger_id"))).first<Trigger & { draft?: string | null; name?: string | null }>();
    if (!t) return back("That automation is gone.");
    const graph = await editorGraph(d, t);
    const name = g("name") || t.name || t.keyword;
    const tid = (await r.prepare(`INSERT INTO flow_templates (name, source_slug, source_trigger_id, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`).bind(name, src.slug, t.id, JSON.stringify({ name, graph }), now).first<{ id: number }>())!.id;
    const targets = formList(f, "targets").filter((s) => s !== src.slug);
    if (!targets.length) return back(`Captured “${name}”.`, `&source=${src.slug}`);
    return back(`Captured “${name}”. ${await pushTo(env, targets, name, graph, Boolean(f.get("publish")))}`, `&source=${src.slug}#t${tid}`);
  }
  if (what === "push") {
    const row = await r.prepare(`SELECT payload FROM flow_templates WHERE id = ?1`).bind(Number(g("template_id"))).first<{ payload: string }>();
    if (!row) return back("That template is gone.");
    const { name, graph } = JSON.parse(row.payload) as { name: string; graph: Graph };
    const targets = formList(f, "targets");
    if (!targets.length) return back("Pick at least one account.");
    return back(await pushTo(env, targets, name, graph, Boolean(f.get("publish"))));
  }
  return back();
}

// The graph as a new automation in each target account: off and as a draft (Automations → open it → Publish), or
// published right away when asked and safe (validates, no clash with a live DM keyword there).
async function pushTo(env: Env, slugs: string[], name: string, graph: Graph, publishIt: boolean): Promise<string> {
  const out: string[] = [];
  const now = Date.now();
  const g: Graph = { ...graph, trigger: { ...graph.trigger, media_id: null }, more: (graph.more ?? []).map((m) => ({ ...m, media_id: null })) };
  for (const slug of slugs) {
    const a = await getAccount(env, slug);
    if (!a) continue;
    try {
      const d = accountDb(env, a);
      const row = await d
        .prepare(`INSERT INTO triggers (source, keyword, name, dm, public_reply, enabled, folder, draft, created_at, updated_at) VALUES (?1, ?2, ?3, '', ?4, 0, 'Fleet', ?5, ?6, ?6) RETURNING id`)
        .bind(g.trigger.source, g.trigger.keyword || "*", name, g.trigger.public_reply, JSON.stringify(g), now)
        .first<{ id: number }>();
      await d.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'trigger', 'trigger', '{}', 0, 0)`).bind(row!.id).run();
      if (!publishIt) {
        out.push(`@${a.handle}: draft`);
        continue;
      }
      const problems = validate(g);
      const clash = problems.length ? null : await dmKeywordOwner(d, row!.id, dmWords([g.trigger, ...g.more]));
      if (problems.length || clash) {
        out.push(`@${a.handle}: draft (${problems[0] ?? `DM keyword “${clash!.word}” is already used`})`);
        continue;
      }
      await publish(d, row!.id, g, now);
      out.push(`@${a.handle}: published`);
    } catch (e) {
      out.push(`@${a.handle}: failed (${String(e).slice(0, 80)})`);
    }
  }
  return out.join(" · ");
}

// ---------- ingest: outside tools log into the fleet ----------

const INGEST_KINDS = new Set<EventKind>(["dm_in", "dm_out", "comment", "public_reply", "handoff", "error", "rate_limit"]);

function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// POST /fleet/ingest  (X-Ingest-Secret: <INGEST_SECRET>  or  Authorization: Bearer <INGEST_SECRET>)
// Body: one event or { "events": [ ...up to 100 ] }. An event:
//   { "account": "acct-01" | "<instagram handle>", "kind": "dm_in" | "dm_out" | "comment" | "public_reply" | "handoff" | "error" | "rate_limit",
//     "subscriber_id": "...", "username": "...", "text": "...", "source": "tiktok", "status": "sent", "error": null,
//     "ref": "...", "keyword": "...", "at": 1764590000000 }
// An account the fleet doesn't know is logged under the given slug (lowercase, a-z 0-9 -), so other channels show too.
async function ingest(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  const secret = req.headers.get("X-Ingest-Secret") ?? (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!env.INGEST_SECRET || !sameSecret(secret, env.INGEST_SECRET)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return Response.json({ ok: false, error: "JSON body required" }, { status: 400 });
  const events = (Array.isArray(body.events) ? body.events : [body]).slice(0, 100) as Record<string, unknown>[];
  const accounts = await listAccounts(env);
  const errors: string[] = [];
  let recorded = 0;
  for (const [i, ev] of events.entries()) {
    const s = (k: string) => (ev[k] == null ? null : String(ev[k]));
    const ref = (s("account") ?? "").replace(/^@/, "").toLowerCase();
    const acct = accounts.find((a) => a.slug === ref || a.handle.toLowerCase() === ref);
    const slug = acct?.slug ?? (SLUG_RE.test(ref) ? ref : null);
    const kind = s("kind") as EventKind | null;
    if (!slug) {
      errors.push(`#${i}: account required`);
      continue;
    }
    if (!kind || !INGEST_KINDS.has(kind)) {
      errors.push(`#${i}: kind must be one of ${[...INGEST_KINDS].join(", ")}`);
      continue;
    }
    const at = Number(ev.at) > 1e12 ? Number(ev.at) : Date.now();
    const ctx = { slug, registry: env.REGISTRY_DB ?? null, live: env.LIVE };
    const source = s("source") ?? "external";
    if (kind === "dm_in" && s("subscriber_id")) {
      await writeInbound(ctx, { subscriber_id: s("subscriber_id")!, username: s("username"), text: s("text") ?? "", at, source }, at);
    } else if (kind === "dm_out") {
      await writeSend({ ...ctx, source }, { subscriber_id: s("subscriber_id"), username: s("username"), text: s("text") ?? "", ok: s("status") !== "failed", error: s("error"), mid: s("ref"), source }, at);
    } else {
      await writeEvent(ctx, kind, { source, subscriber_id: s("subscriber_id"), actor_username: s("username"), trigger_keyword: s("keyword"), body: s("text"), status: s("status"), error: s("error"), ref: s("ref") }, at);
    }
    recorded++;
  }
  return Response.json({ ok: errors.length === 0, recorded, errors }, { status: recorded || !errors.length ? 200 : 400 });
}
