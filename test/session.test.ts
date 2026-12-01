import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import worker from "../src/index";
import { hasSession, sessionCookie } from "../src/session";
import { graph, hmacHex, useAccount, useMetaState, useOtherToken, usePage } from "../src/meta";
import type { Env } from "../src/setter";

const OWNER = "17840000000000001";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeEnv(): Env {
  return {
    DB: makeD1(),
    AI: {} as Ai,
    OPENAI_API_KEY: "test",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rv",
    SKOOL_LINK: "https://www.skool.com/your-community/about",
    AUTOPILOT: "false",
    REPLY_DELAY_MIN_S: "60",
    REPLY_DELAY_MAX_S: "240",
    TRANSPORT: "meta",
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
  };
}

let meId = OWNER;
let meName = "";
let calls: string[] = [];
beforeEach(() => {
  meId = OWNER;
  meName = "";
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("api.instagram.com/oauth/access_token")) return Response.json({ access_token: "short", user_id: 33900000000000001 });
      if (url.includes("graph.instagram.com/access_token")) return Response.json({ access_token: "long" });
      if (url.includes("/me?fields=user_id")) return Response.json({ user_id: meId, username: meName });
      return Response.json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const cookieOf = (res: Response) => (res.headers.get("Set-Cookie") ?? "").split(";")[0];
const withCookie = (path: string, cookie: string) => new Request(`https://x${path}`, { headers: { Cookie: cookie } });

// Start a sign-in; returns a function that finishes it from the same browser (its own state cookie).
async function startLogin(env: Env) {
  const start = await worker.fetch(new Request("https://x/auth/login"), env, ctx);
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get("Location")!).searchParams.get("state");
  const jar = cookieOf(start);
  return () => worker.fetch(new Request(`https://x/auth/callback?code=abc&state=${state}`, { headers: { Cookie: jar } }), env, ctx);
}
const loginFlow = async (env: Env) => (await startLogin(env))();

describe("log in with Instagram", () => {
  it("signs a cookie that opens the console, and rejects tampered or expired ones", async () => {
    const env = makeEnv();
    const c = (await sessionCookie(env, Date.now())).split(";")[0];
    expect(await hasSession(withCookie("/admin/dashboard", c), env)).toBe(true);
    expect(await hasSession(withCookie("/admin/dashboard", c.replace(/.$/, (x) => (x === "0" ? "1" : "0"))), env)).toBe(false);
    expect(await hasSession(withCookie("/admin/dashboard", c), env, Date.now() + 91 * 24 * 3600 * 1000)).toBe(false);
    expect((await worker.fetch(withCookie("/admin/dashboard", c), env, ctx)).status).toBe(200);
  });

  it("sends a visitor with no credentials to the login page; the password path still works", async () => {
    const env = makeEnv();
    const res = await worker.fetch(new Request("https://x/admin/inbox"), env, ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://x/login");
    expect(await (await worker.fetch(new Request("https://x/login"), env, ctx)).text()).toContain("Log in with Instagram");
    expect((await worker.fetch(new Request("https://x/admin/password"), env, ctx)).status).toBe(401);
    const basic = new Request("https://x/admin/password", { headers: { Authorization: `Basic ${btoa("j:pw")}` } });
    expect((await worker.fetch(basic, env, ctx)).headers.get("Location")).toBe("https://x/admin/dashboard");
  });

  it("lets the owner in with a fresh token, and turns any other Instagram account away", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "ig_account_id", OWNER);
    const ok = await loginFlow(env);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Location")).toBe("https://x/admin/dashboard");
    expect(await hasSession(withCookie("/admin", cookieOf(ok)), env)).toBe(true);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("long");

    meId = "17841400000000000";
    const no = await loginFlow(env);
    expect(no.status).toBe(403);
    expect(no.headers.get("Set-Cookie")).not.toContain("dms_session="); // only the state cookie is cleared
    expect(await no.text()).toContain("the one this setter runs");
  });

  it("the first sign-in on a fresh install claims and connects it, and only the account it was set up for can", async () => {
    const env = makeEnv();
    // The handle this install was set up for, as the login page shows it.
    const handle = (await (await worker.fetch(new Request("https://x/login"), env, ctx)).text()).match(/name="username"[^>]*value="([^"]+)"/)![1];

    meName = "someone.else";
    const stranger = await loginFlow(env);
    expect(await stranger.text()).toContain(`set up for @${handle}`);
    expect(await db.getSetting(env.DB, "ig_account_id")).toBeNull();
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();

    meName = handle.toUpperCase(); // Instagram usernames aren't case-sensitive
    const owner = await loginFlow(env);
    expect(owner.status).toBe(303);
    expect(await hasSession(withCookie("/admin/dashboard", cookieOf(owner)), env)).toBe(true);
    expect(await db.getSetting(env.DB, "ig_account_id")).toBe(OWNER);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("long");
    expect(await db.getSetting(env.DB, "ig_user_id")).toBeTruthy(); // connected, as /auth/start would
    expect(calls.some((u) => u.includes("/me/subscribed_apps"))).toBe(true); // DMs and comments now arrive
  });

  it("a forged state, or one from another browser, can't log anyone in, and shows the login page", async () => {
    const env = makeEnv();
    const res = await worker.fetch(new Request("https://x/auth/callback?code=abc&state=login:forged"), env, ctx);
    expect(res.status).toBe(403);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Set-Cookie")).not.toContain("dms_session=");
  });

  it("two sign-ins in flight at once (phone + laptop) both work", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "ig_account_id", OWNER);
    const phone = await startLogin(env);
    const laptop = await startLogin(env);
    expect((await laptop()).headers.get("Set-Cookie")).toContain("dms_session=");
    expect((await phone()).headers.get("Set-Cookie")).toContain("dms_session=");
  });
});

describe("favicon", () => {
  it("every page carries the 📫 icon, and /favicon.ico serves it", async () => {
    const env = makeEnv();
    const login = await (await worker.fetch(new Request("https://x/login"), env, ctx)).text();
    expect(login).toContain('<link rel="icon" href="data:image/svg+xml,');
    expect(decodeURIComponent(login)).toContain("📫");
    const ico = await worker.fetch(new Request("https://x/favicon.ico"), env, ctx);
    expect(ico.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(await ico.text()).toContain("📫");
  });
});

describe("password form", () => {
  const form = (pw: string, ua = "Mozilla/5.0 (Macintosh)") =>
    new Request("https://x/login", { method: "POST", body: new URLSearchParams({ username: "yourhandle", password: pw }), headers: { "User-Agent": ua } });

  it("the right password sets the same 90-day cookie; a wrong one doesn't", async () => {
    const env = makeEnv();
    const ok = await worker.fetch(form("pw"), env, ctx);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Location")).toBe("https://x/admin/dashboard");
    expect(await hasSession(withCookie("/admin", cookieOf(ok)), env)).toBe(true);
    const no = await worker.fetch(form("nope"), env, ctx);
    expect(no.status).toBe(403);
    expect(no.headers.get("Set-Cookie")).toBeNull();
    expect(await no.text()).toContain("Wrong password");
  });

  it("phones only get the password form (Instagram's app hijacks its consent screen there)", async () => {
    const env = makeEnv();
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) CriOS/140.0";
    const phone = await (await worker.fetch(new Request("https://x/login", { headers: { "User-Agent": iphone } }), env, ctx)).text();
    expect(phone).toContain('autocomplete="current-password"');
    expect(phone).not.toContain("Log in with Instagram"); // nothing on a phone may open Instagram's app
    const hop = await worker.fetch(new Request("https://x/auth/login", { headers: { "User-Agent": iphone } }), env, ctx);
    expect(hop.headers.get("Location")).toBe("https://x/login");
    const desk = await (await worker.fetch(new Request("https://x/login"), env, ctx)).text();
    expect(desk.indexOf("Log in with Instagram")).toBeLessThan(desk.indexOf('autocomplete="current-password"'));
  });
});

describe("Unified login (Meta apps created since late October 2026)", () => {
  const ACCT = "17841499999999999";
  let accounts: { id: string; username?: string }[] = [];
  let pages: Response | object[] = [];
  let handle = "";
  const unifiedEnv = (): Env => ({ ...makeEnv(), META_IG_APP_ID: "1234567890", META_LOGIN_CONFIG_ID: "cfg42" });
  beforeEach(async () => {
    handle = (await (await worker.fetch(new Request("https://x/login"), makeEnv(), ctx)).text()).match(/name="username"[^>]*value="([^"]+)"/)![1];
    accounts = [{ id: ACCT, username: handle }];
    pages = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.includes("graph.facebook.com/v26.0/oauth/access_token")) return Response.json({ access_token: "EAAsuat" });
        if (url.includes("graph.facebook.com/v26.0/me/assigned_instagram_accounts")) return Response.json({ data: accounts });
        if (url.includes("graph.facebook.com/v26.0/me/assigned_pages")) return pages instanceof Response ? pages.clone() : Response.json({ data: pages });
        return Response.json({});
      }),
    );
  });
  afterEach(() => useAccount(null));

  it("logs in through the configuration, claims the account it was set up for, and calls graph.facebook.com with its id", async () => {
    const env = unifiedEnv();
    const start = await worker.fetch(new Request("https://x/auth/login"), env, ctx);
    const to = new URL(start.headers.get("Location")!);
    expect(to.origin + to.pathname).toBe("https://www.facebook.com/dialog/oauth");
    expect(to.searchParams.get("config_id")).toBe("cfg42");
    expect(to.searchParams.get("client_id")).toBe("1234567890");
    expect(to.searchParams.get("scope")).toBeNull();

    const res = await loginFlow(env);
    expect(res.status).toBe(303);
    expect(await hasSession(withCookie("/admin/dashboard", cookieOf(res)), env)).toBe(true);
    expect(await db.getSetting(env.DB, "ig_account_id")).toBe(ACCT);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("EAAsuat");
    expect(calls.some((u) => u.startsWith(`https://graph.facebook.com/v26.0/${ACCT}/subscribed_apps?`))).toBe(true);
    expect(calls.some((u) => u.includes("graph.instagram.com") || u.includes("api.instagram.com"))).toBe(false);

    // Later requests address the account by id on graph.facebook.com (the console refreshes its profile from /me).
    calls = [];
    await worker.fetch(withCookie("/admin/dashboard", cookieOf(res)), env, ctx);
    expect(calls.some((u) => u.startsWith(`https://graph.facebook.com/v26.0/${ACCT}?fields=`))).toBe(true);
    expect(calls.some((u) => u.includes("graph.instagram.com"))).toBe(false);
  });

  it("every login saves the Page messages go out through; one that no longer shares it drops it, a failed lookup doesn't", async () => {
    const env = unifiedEnv();
    const saved = async () => [await db.getSetting(env.DB, "page_id"), await db.getSetting(env.DB, "page_token")];
    pages = [{ id: "163200000000001", access_token: "EAApage", instagram_business_account: { id: ACCT } }];
    expect((await loginFlow(env)).status).toBe(303);
    expect(await saved()).toEqual(["163200000000001", "EAApage"]);
    pages = Response.json({ error: { message: "An unknown error occurred", code: 1 } }, { status: 500 }); // Meta couldn't be asked
    expect((await loginFlow(env)).status).toBe(303); // signing in still works
    expect(await saved()).toEqual(["163200000000001", "EAApage"]);
    pages = [{ id: "777", access_token: "EAAother", instagram_business_account: { id: "17841400000000001" } }]; // another account's Page only
    expect((await loginFlow(env)).status).toBe(303);
    expect(await saved()).toEqual([null, null]);
  });

  it("turns away a login that shares another account, or none, with a reason", async () => {
    const env = unifiedEnv();
    accounts = [{ id: "17841400000000001", username: "someone.else" }];
    expect(await (await loginFlow(env)).text()).toContain(`set up for @${handle}`);
    accounts = [];
    expect(await (await loginFlow(env)).text()).toContain("business_management");
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();
    // Once claimed, only that account gets in, even if the login also shares others.
    await db.setSetting(env.DB, "ig_account_id", ACCT);
    accounts = [{ id: "17841400000000001", username: handle }];
    expect(await (await loginFlow(env)).text()).toContain("the one this setter runs");
    accounts = [{ id: "17841400000000001" }, { id: ACCT }];
    expect((await loginFlow(env)).status).toBe(303);
  });

  it("an install without the configuration id stays on Instagram Login", async () => {
    const env = makeEnv();
    const start = await worker.fetch(new Request("https://x/auth/login"), env, ctx);
    expect(start.headers.get("Location")).toContain("https://www.instagram.com/oauth/authorize?");
  });
});

describe("graph()", () => {
  afterEach(() => useAccount(null));
  it("goes by the call's own token: Unified login's to graph.facebook.com with the account id for /me, Instagram Login's as before", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (seen.push(url), Response.json({ ok: true }))));
    useAccount("1784");
    const ig = { headers: { Authorization: "Bearer IGAAold" } };
    const fb = { headers: { Authorization: "Bearer EAAnew" } };
    await graph("/me/messages", { method: "POST", ...ig });
    await graph("/me?fields=user_id", ig);
    await graph("/me/messages", { method: "POST", ...fb });
    await graph("/me?fields=username", fb);
    await graph("/media123/comments?limit=50", fb);
    await graph("https://graph.facebook.com/v26.0/1784/conversations?after=abc", fb);
    await graph("/messenger_profile_x", fb); // only "/me" itself is the account, not anything that starts with it
    await graph("/me/subscribed_apps?access_token=EAAnew", { method: "POST" }); // a token in the query counts too
    expect(seen).toEqual([
      "https://graph.instagram.com/v26.0/me/messages",
      "https://graph.instagram.com/v26.0/me?fields=user_id",
      "https://graph.facebook.com/v26.0/1784/messages",
      "https://graph.facebook.com/v26.0/1784?fields=username",
      "https://graph.facebook.com/v26.0/media123/comments?limit=50",
      "https://graph.facebook.com/v26.0/1784/conversations?after=abc",
      "https://graph.facebook.com/v26.0/messenger_profile_x",
      "https://graph.facebook.com/v26.0/1784/subscribed_apps?access_token=EAAnew",
    ]);
  });

  it("a message refused as not the thread owner goes once more on the other login, else throws the first error", async () => {
    const NOT_OWNER = { error: { message: "The action is invalid as it's not the thread owner", code: 100, error_subcode: 2534037 } };
    const seen: { url: string; auth: string | null; body: string }[] = [];
    let second: object = { message_id: "aWdfZAold" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({ url, auth: new Headers(init?.headers).get("Authorization"), body: String(init?.body ?? "") });
        return url.startsWith("https://graph.facebook.com") ? Response.json(NOT_OWNER, { status: 400 }) : Response.json(second, { status: "error" in second ? 400 : 200 });
      }),
    );
    useAccount("1784");
    const send = (body: object) => graph<{ message_id: string }>("/me/messages", { method: "POST", headers: { Authorization: "Bearer EAAnew", "Content-Type": "application/json" }, body: JSON.stringify(body) });

    useOtherToken(null);
    await expect(send({ recipient: { id: "5" }, message: { text: "a" } })).rejects.toThrow(/not the thread owner/);
    expect(seen).toHaveLength(1); // an install that never moved: nothing to retry with

    seen.length = 0;
    useOtherToken("IGAAold");
    expect(await send({ recipient: { id: "5" }, message: { text: "b" }, reply_to: { mid: "bmV3X2lnX2RtX2new" } })).toEqual({ message_id: "aWdfZAold" });
    expect(seen.map((s) => [s.url, s.auth])).toEqual([
      ["https://graph.facebook.com/v26.0/1784/messages", "Bearer EAAnew"],
      ["https://graph.instagram.com/v26.0/me/messages", "Bearer IGAAold"],
    ]);
    expect(JSON.parse(seen[1].body)).toEqual({ recipient: { id: "5" }, message: { text: "b" } }); // its quote can't cross logins

    seen.length = 0;
    second = { error: { message: "The action is invalid as it's not the thread owner", code: 100 } }; // Manychat owns it
    await expect(send({ recipient: { id: "5" }, message: { text: "c" } })).rejects.toThrow(/instagram 400 code 100: The action is invalid/);
    expect(seen).toHaveLength(2);
    second = { error: { message: "Application request limit reached", code: 4 } }; // may have gone out: not a refusal
    await expect(send({ recipient: { id: "5" }, message: { text: "d" } })).rejects.toThrow(/code 4: Application request limit/);

    seen.length = 0;
    await expect(graph("/me/conversations?user_id=5", { headers: { Authorization: "Bearer EAAnew" } })).rejects.toThrow(); // only messages retry
    expect(seen).toHaveLength(1);
    useOtherToken(null);
  });

  it("through the Page too, and by the refusal's subcode when the words differ", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({ url, auth: new Headers(init?.headers).get("Authorization") });
        return url.startsWith("https://graph.facebook.com")
          ? Response.json({ error: { message: "This app does not have ownership of the thread", code: 10, error_subcode: 2534037 } }, { status: 400 })
          : Response.json({ message_id: "aWdfZAold" });
      }),
    );
    useMetaState(null, null, null); // the rate limit the test above ended on
    useAccount("1784");
    usePage({ id: "1632", token: "EAApage" });
    const send = () => graph<{ message_id: string }>("/me/messages", { method: "POST", headers: { Authorization: "Bearer EAAnew", "Content-Type": "application/json" }, body: JSON.stringify({ recipient: { id: "5" }, message: { text: "a" } }) });
    // No other login to try: the error says it in the words callers match (the Manychat fallback in src/setter.ts).
    await expect(send()).rejects.toThrow(/instagram 400 code 10: This app does not have ownership of the thread \(not the thread owner\)/);
    seen.length = 0;
    useOtherToken("IGAAold");
    expect(await send()).toEqual({ message_id: "aWdfZAold" });
    expect(seen.map((s) => [s.url, s.auth])).toEqual([
      ["https://graph.facebook.com/v26.0/me/messages", "Bearer EAApage"],
      ["https://graph.instagram.com/v26.0/me/messages", "Bearer IGAAold"],
    ]);
    useOtherToken(null);
    usePage(null);
  });
});

describe("moving a live install from Instagram Login to Unified login, with no gap", () => {
  // Instagram Login's app stays in META_IG_APP_ID / META_APP_SECRET ("appsecret"); the Unified one is named beside it.
  const LIVE = { META_LOGIN_CONFIG_ID: "cfg42", META_UNIFIED_APP_ID: "1571", META_UNIFIED_APP_SECRET: "fbsecret" };
  const admin = (path: string) => new Request(`https://x${path}`, { headers: { Authorization: `Basic ${btoa("j:pw")}` } });
  let log: string[] = [];
  let next = "EAAnew";
  let pages: { id?: string; access_token?: string; instagram_business_account?: { id: string } }[] = [];
  beforeEach(() => {
    log = [];
    pages = [{ id: "163200000000001", access_token: "EAApage", instagram_business_account: { id: OWNER } }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        log.push(`${init?.method ?? "GET"} ${url}`);
        if (url.includes("graph.facebook.com/v26.0/oauth/access_token")) return Response.json({ access_token: next });
        if (url.includes("/me/assigned_instagram_accounts")) return Response.json({ data: [{ id: OWNER }] });
        if (url.includes("/me/assigned_pages")) return Response.json({ data: pages });
        if (url.includes("api.instagram.com/oauth/access_token")) return Response.json({ access_token: "short", user_id: 33900000000000001 });
        if (url.includes("graph.instagram.com/access_token")) return Response.json({ access_token: next });
        if (url.includes("/me?fields=user_id")) return Response.json({ user_id: OWNER });
        return Response.json({});
      }),
    );
  });
  afterEach(() => useAccount(null));

  async function live() {
    const env = { ...makeEnv(), ...LIVE };
    await db.setSetting(env.DB, "ig_account_id", OWNER);
    await db.setSetting(env.DB, "ig_user_id", "33900000000000001");
    await db.setSetting(env.DB, "ig_token", "IGAAold");
    return env;
  }
  async function move(env: Env, path: string) {
    const start = await worker.fetch(admin(path), env, ctx);
    const to = new URL(start.headers.get("Location")!);
    const state = to.searchParams.get("state");
    const done = await worker.fetch(new Request(`https://x/auth/callback?code=abc&state=${state}`, { headers: { Cookie: cookieOf(start) } }), env, ctx);
    return { to, done };
  }
  async function webhook(env: Env, secret: string, mid: string) {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: OWNER, messaging: [{ sender: { id: "555" }, recipient: { id: OWNER }, timestamp: 1, message: { mid, text: "hi" } }] }] });
    const res = await worker.fetch(new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex(secret, body)}` } }), env, ctx);
    return { status: res.status, stored: Boolean(await env.DB.prepare(`SELECT 1 FROM messages WHERE mid = ?1`).bind(mid).first()) };
  }

  it("console sign-ins keep the login in use; /auth/start is the move", async () => {
    const env = await live();
    expect((await worker.fetch(new Request("https://x/auth/login"), env, ctx)).headers.get("Location")).toContain("https://www.instagram.com/oauth/authorize?");
    const to = new URL((await worker.fetch(admin("/auth/start"), env, ctx)).headers.get("Location")!);
    expect(to.origin + to.pathname).toBe("https://www.facebook.com/dialog/oauth");
    expect(to.searchParams.get("client_id")).toBe("1571");
  });

  it("only the app whose token is in use counts, before and after the switch", async () => {
    const env = await live();
    expect(await webhook(env, "fbsecret", "u1")).toEqual({ status: 200, stored: false }); // new app, not in use yet
    expect(await webhook(env, "appsecret", "i1")).toEqual({ status: 200, stored: true });
    expect((await webhook(env, "nobody", "x1")).status).toBe(401);
    await db.setSetting(env.DB, "ig_token", "EAAnew");
    expect(await webhook(env, "appsecret", "i2")).toEqual({ status: 200, stored: false }); // old app, moved off
    expect(await webhook(env, "fbsecret", "u2")).toEqual({ status: 200, stored: true });
  });

  it("subscribes the new app before the switch, leaves the old one only its taps after, and goes back the same way", async () => {
    const env = await live();
    const { done } = await move(env, "/auth/start");
    expect(done.status).toBe(303);
    expect(await db.getSetting(env.DB, "ig_token")).toBe("EAAnew");
    expect(await db.getSetting(env.DB, "ig_token_previous")).toBe("IGAAold");
    const sub = log.indexOf(`POST https://graph.facebook.com/v26.0/${OWNER}/subscribed_apps?subscribed_fields=messages%2Cmessaging_postbacks%2Cmessaging_seen%2Ccomments%2Clive_comments%2Cstandby&access_token=EAAnew`);
    const taps = log.indexOf("POST https://graph.instagram.com/v26.0/me/subscribed_apps?subscribed_fields=messaging_postbacks&access_token=IGAAold");
    expect(sub).toBeGreaterThan(-1);
    expect(taps).toBeGreaterThan(sub);
    expect(log.some((l) => l.includes("client_id=1571") && l.includes("client_secret=fbsecret"))).toBe(true);

    log = [];
    next = "IGAAback";
    const back = await move(env, "/auth/start?login=instagram");
    expect(back.to.origin).toBe("https://www.instagram.com");
    expect(await db.getSetting(env.DB, "ig_token")).toBe("IGAAback");
    expect(log).toContain("POST https://graph.instagram.com/v26.0/me/subscribed_apps?subscribed_fields=messages%2Cmessaging_postbacks%2Cmessaging_seen%2Ccomments%2Clive_comments&access_token=IGAAback");
    expect(log).toContain(`POST https://graph.facebook.com/v26.0/${OWNER}/subscribed_apps?subscribed_fields=messaging_postbacks&access_token=EAAnew`);
    next = "EAAnew";
  });

  // Conversation Routing: a thread another app owns (Manychat, or the old login's app for a day after a switch) sends
  // its events to that app, and to ours under standby. The tap of a card goes to the owner.
  async function signed(env: Env, secret: string, entry: object) {
    const body = JSON.stringify({ object: "instagram", entry: [{ id: OWNER, time: 1, ...entry }] });
    return worker.fetch(new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex(secret, body)}` } }), env, ctx);
  }
  const rows = (env: Env, lead: string) => env.DB.prepare(`SELECT mid, text FROM messages WHERE subscriber_id = ?1 ORDER BY id`).bind(lead).all<{ mid: string; text: string }>().then((r) => r.results);

  it("standby events count like messaging ones: a DM and a tap in a thread another app owns", async () => {
    const env = await live();
    await db.setSetting(env.DB, "ig_token", "EAAnew");
    await signed(env, "fbsecret", { standby: [{ sender: { id: "556" }, recipient: { id: OWNER }, timestamp: 1795800000123, message: { mid: "sb1", text: "yo" } }] });
    await signed(env, "fbsecret", { standby: [{ sender: { id: "557" }, recipient: { id: OWNER }, timestamp: 1795800000456, postback: { mid: "p1", title: "Send the Link!", payload: "b:999:x" } }] });
    expect(await rows(env, "556")).toEqual([{ mid: "sb1", text: "yo" }]);
    expect(await rows(env, "557")).toEqual([{ mid: "pb:557:1795800000456", text: "[tapped] Send the Link!" }]);
  });

  it("the other login's app counts for its taps only, and a tap that reaches both apps is one tap", async () => {
    const env = await live();
    await db.setSetting(env.DB, "ig_token", "EAAnew");
    await db.setSetting(env.DB, "ig_token_previous", "IGAAold");
    // The same tap through each app: its id in each login's encoding, its time a few ms apart.
    const KEY = `${OWNER}:340282366841710301244259842834358898851:7406112233445566`;
    const id = (prefix: string) => Buffer.from(`${prefix}item:1:IGMessageID:${KEY}`).toString("base64url");
    const tap = (mid: string, at: number) => ({ sender: { id: "558" }, recipient: { id: OWNER }, timestamp: at, postback: { mid, title: "Send the Link!", payload: "b:999:x" } });
    expect((await signed(env, "appsecret", { messaging: [tap(id("ig_dm_"), 1795800000789)] })).status).toBe(200);
    expect(await signed(env, "fbsecret", { standby: [tap(id("new_ig_dm_"), 1795800000792)] }).then((r) => r.status)).toBe(200);
    expect(await rows(env, "558")).toEqual([{ mid: `pb:558:${KEY}`, text: "[tapped] Send the Link!" }]);
    expect(await webhook(env, "appsecret", "i3")).toEqual({ status: 200, stored: false }); // its DMs still don't
  });

  it("refuses the move when the Page the account is linked to wasn't shared: nothing changes", async () => {
    const env = await live();
    pages = [{ id: "777", access_token: "EAAother", instagram_business_account: { id: "17841400000000009" } }];
    const { done } = await move(env, "/auth/start");
    expect(await done.text()).toContain("Nothing moved");
    expect(await db.getSetting(env.DB, "ig_token")).toBe("IGAAold");
    expect(log.some((l) => l.includes("subscribed_apps"))).toBe(false);
    // ...or was shared without its token, which messages need: the same.
    pages = [{ id: "163200000000001", instagram_business_account: { id: OWNER } }];
    expect(await (await move(env, "/auth/start")).done.text()).toContain("Nothing moved");
    expect(await db.getSetting(env.DB, "ig_token")).toBe("IGAAold");
  });

  it("the move saves the Page and the login to fall back on before the token that makes it the one in use", async () => {
    const env = await live();
    const order: string[] = [];
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      const st = prepare(sql);
      const bind = st.bind.bind(st);
      st.bind = ((...a: unknown[]) => {
        if (/INSERT INTO settings/.test(sql) && typeof a[0] === "string") order.push(a[0]);
        return bind(...a);
      }) as typeof st.bind;
      return st;
    }) as typeof env.DB.prepare;
    expect((await move(env, "/auth/start")).done.status).toBe(303);
    const at = (k: string) => order.indexOf(k);
    expect(at("page_token")).toBeGreaterThan(-1);
    expect(at("page_token")).toBeLessThan(at("ig_token"));
    expect(at("ig_token_previous")).toBeLessThan(at("ig_token"));
    expect([await db.getSetting(env.DB, "page_id"), await db.getSetting(env.DB, "page_token"), await db.getSetting(env.DB, "ig_token_previous")]).toEqual(["163200000000001", "EAApage", "IGAAold"]);
  });

  it("the old app's deauthorize only drops the old token, never the one in use", async () => {
    const env = await live();
    await db.setSetting(env.DB, "ig_token", "EAAnew");
    await db.setSetting(env.DB, "ig_token_previous", "IGAAold");
    const deauth = async (secret: string) => {
      const payload = Buffer.from(JSON.stringify({ user_id: "42" })).toString("base64url");
      const sig = Buffer.from(await hmacHex(secret, payload), "hex").toString("base64url");
      const body = new URLSearchParams({ signed_request: `${sig}.${payload}` });
      return (await worker.fetch(new Request("https://x/deauthorize", { method: "POST", body }), env, ctx)).status;
    };
    expect(await deauth("appsecret")).toBe(200); // the Instagram Login app, moved off
    expect(await db.getSetting(env.DB, "ig_token")).toBe("EAAnew");
    expect(await db.getSetting(env.DB, "ig_token_previous")).toBeNull();
    expect(await deauth("fbsecret")).toBe(200); // the app in use
    expect(await db.getSetting(env.DB, "ig_token")).toBeNull();
  });

  it("one secret for both (a fresh Unified install that names it twice) still handles every webhook", async () => {
    const env = { ...(await live()), META_APP_SECRET: "same", META_UNIFIED_APP_SECRET: "same" };
    await db.setSetting(env.DB, "ig_token", "EAAnew");
    expect(await webhook(env, "same", "s1")).toEqual({ status: 200, stored: true });
  });
});
