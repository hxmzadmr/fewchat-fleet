// The fleet console's own login: one password (FLEET_PASSWORD, else ADMIN_PASSWORD) for the fleet pages and every
// account's console under /a/<slug>/, and a signed 30-day cookie. Each account's own Instagram login (/a/<slug>/auth)
// still connects that account; it isn't how you get in.

import { hmacHex } from "./meta";
import type { Env } from "./setter";
import { FAVICON, LOGO } from "./theme";

const COOKIE = "fleet_session";
const TTL_S = 30 * 24 * 60 * 60;

export const fleetPassword = (env: Env) => env.FLEET_PASSWORD || env.ADMIN_PASSWORD || "";
// Signed with FLEET_KEY when there is one (it already has to be secret), else the password itself: changing the
// password signs everyone out.
const sign = (env: Env, exp: number) => hmacHex(`${env.FLEET_KEY || fleetPassword(env)}:fleet-session`, `fleet:${exp}`);

export async function fleetSessionCookie(env: Env, now: number): Promise<string> {
  const exp = Math.floor(now / 1000) + TTL_S;
  return `${COOKIE}=${exp}.${await sign(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL_S}`;
}
export const clearFleetCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export async function hasFleetSession(req: Request, env: Env, now = Date.now()): Promise<boolean> {
  if (!fleetPassword(env)) return false;
  const m = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]{64})`));
  if (!m || Number(m[1]) * 1000 < now) return false;
  const expected = await sign(env, Number(m[1]));
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0;
}

// Basic auth with the fleet password works too (scripts: scripts/fc.mjs, curl).
export function fleetBasicAuth(req: Request, env: Env): boolean {
  const pw = fleetPassword(env);
  const h = req.headers.get("Authorization") ?? "";
  if (!pw || !h.startsWith("Basic ")) return false;
  try {
    const [, pass] = atob(h.slice(6)).split(/:(.*)/s);
    return pass === pw;
  } catch {
    return false;
  }
}

export const isFleetAdmin = async (req: Request, env: Env) => (await hasFleetSession(req, env)) || fleetBasicAuth(req, env);

// Only same-site paths: never bounce a login to another host.
export const safeNext = (next: string | null) => (next && next.startsWith("/") && !next.startsWith("//") ? next : "/fleet");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function fleetLoginPage(error: string | null, next: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Log in · FewChat Fleet</title>${FAVICON}
<style>:root{--bg:#fff;--ink:#000;--mut:#737373;--line:#dbdbdb}@media (prefers-color-scheme:dark){:root{--bg:#000;--ink:#f5f5f5;--mut:#a8a8a8;--line:#262626}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{width:min(350px,calc(100vw - 32px));text-align:center;padding:40px 0}.logo{font-size:44px;margin-bottom:12px}h1{font-size:22px;margin:0 0 6px}p{color:var(--mut);margin:0 0 24px}
form{display:grid;gap:8px}input{height:40px;box-sizing:border-box;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--ink);padding:0 12px;font:inherit}
button{height:44px;border:0;border-radius:10px;background:#0095f6;color:#fff;font:600 14px/1 inherit;cursor:pointer}.err{color:#ed4956}</style></head>
<body><main><div class="logo" aria-hidden="true">${LOGO}</div><h1>FewChat Fleet</h1><p>Every account, one console.</p>${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/fleet/login"><input type="hidden" name="next" value="${esc(next)}"><input name="username" autocomplete="username" value="fleet" readonly aria-label="Account">
<input name="password" type="password" autocomplete="current-password" placeholder="Password" required autofocus aria-label="Password"><button>Log in</button></form></main></body></html>`,
    { status: error ? 403 : 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}
