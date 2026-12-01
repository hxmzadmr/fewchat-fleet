import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import worker from "../src/index";
import { fetchMessage, fetchProfile, graph, hookMid, metaBusy, metaHeld, pageMid, react, sendText, useAccount, useMetaState, useOtherToken, usePage } from "../src/meta";
import type { Env } from "../src/setter";

// Unified login sends messages through the account's Facebook Page (`page` in src/meta.ts): the Page's own budget,
// not the Meta app's 200 calls an hour. Seen 2026-11-29 on a one-user app: the account route was refused (code 4)
// after 176 calls while the same calls through the Page kept going, and each kind of call answered with its own budget.

const ACCT = "17841400000000001";
const PAGE = { id: "163200000000001", token: "EAApage" };
const SYS = "EAAsys";
const LEAD = "990011";
const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 29, 18, 0, 0);

// Meta's ids: base64 with "Z" written "ZA" and "=" written "ZD". The webhooks' name for a message and the Page's
// differ only in the prefix (checked against a real pair: converting one gave the other exactly).
const id = (text: string) => Buffer.from(text).toString("base64").replace(/Z/g, "ZA").replace(/=/g, "ZD");
const KEY = `${ACCT}:340282366841710300000000000000000000042:33126198863773447199684586547183616`;
const HOOK = id(`new_ig_dm_item:1:IGMessageID:${KEY}`);
const PAGED = id(`ig_dm_item:1:IGMessageID:${KEY}`);

type Call = { url: string; auth: string | null; body: any };
let calls: Call[] = [];
let answer: (c: Call) => Response | undefined = () => undefined;
const sys = { headers: { Authorization: `Bearer ${SYS}` } };

// The usage header each kind of call came back with on the test app: the app's own budget answers X-App-Usage, the
// account's and the Page's X-Business-Use-Case-Usage (type instagram / messenger).
const APP_USAGE = { "x-app-usage": JSON.stringify({ call_count: 75, total_cputime: 0, total_time: 100 }) };
const buc = (of: string, type: string, pct = 1) => ({ "x-business-use-case-usage": JSON.stringify({ [of]: [{ type, call_count: pct, total_cputime: pct, total_time: pct, estimated_time_to_regain_access: 0 }] }) });
const usageOf = (c: Call): Record<string, string> =>
  c.auth === `Bearer ${PAGE.token}` ? buc(PAGE.id, "messenger") : !c.auth?.startsWith("Bearer EAA") ? {} : /\/messages$|fields=name,username|is_user_follow/.test(c.url) ? APP_USAGE : buc(ACCT, "instagram");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  calls = [];
  answer = () => undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const c = { url, auth: new Headers(init?.headers).get("Authorization"), body: typeof init?.body === "string" ? JSON.parse(init.body) : null };
      calls.push(c);
      return answer(c) ?? Response.json(url.endsWith("/messages") ? { recipient_id: LEAD, message_id: c.auth === `Bearer ${PAGE.token}` ? PAGED : HOOK } : { id: "x" }, { headers: usageOf(c) });
    }),
  );
  useAccount(ACCT);
  usePage(PAGE);
});
afterEach(() => {
  useAccount(null);
  usePage(null);
  useMetaState(null, null, null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("message ids on the Page route", () => {
  it("the same message under its other name, both ways; anything else is left alone", () => {
    expect(HOOK.startsWith("bmV3X2lnX2RtX2l0ZAW")).toBe(true); // what Unified login's webhooks carry
    expect(PAGED.startsWith("aWdfZAG1faXRlb")).toBe(true); // what the Page (and Instagram Login) calls it
    expect(pageMid(HOOK)).toBe(PAGED);
    expect(hookMid(PAGED)).toBe(HOOK);
    expect(pageMid(PAGED)).toBe(PAGED);
    expect(hookMid(HOOK)).toBe(HOOK);
    for (const other of ["out-3", "pb:990011:1795000000000", "m1", ""]) expect([pageMid(other), hookMid(other)]).toEqual([other, other]);
  });
});

describe("Unified login with the Page known", () => {
  it("messages go out through the Page with its token; reads, posts and comment replies stay on the account", async () => {
    expect(await sendText(SYS, LEAD, "hi")).toBe(HOOK); // the Page answered with its own id: callers get the webhooks'
    await graph("/me/messages", { method: "POST", headers: { ...sys.headers, "Content-Type": "application/json" }, body: JSON.stringify({ recipient: { comment_id: "c1" }, message: { text: "from your comment" } }) });
    await graph("/me/media?fields=id", sys);
    await graph("/c1/replies?message=sent", { method: "POST", ...sys });
    await graph("/me/messenger_profile", { method: "POST", ...sys, body: "{}" });
    expect(calls.map((c) => [c.url, c.auth])).toEqual([
      ["https://graph.facebook.com/v26.0/me/messages", "Bearer EAApage"],
      ["https://graph.facebook.com/v26.0/me/messages", "Bearer EAApage"],
      [`https://graph.facebook.com/v26.0/${ACCT}/media?fields=id`, "Bearer EAAsys"],
      ["https://graph.facebook.com/v26.0/c1/replies?message=sent", "Bearer EAAsys"],
      [`https://graph.facebook.com/v26.0/${ACCT}/messenger_profile`, "Bearer EAAsys"],
    ]);
    expect(calls[1].body.recipient).toEqual({ comment_id: "c1" }); // a comment's private reply, untouched
  });

  it("a reply quote and a reaction name the message by the Page's id, whichever login it came in on", async () => {
    await sendText(SYS, LEAD, "hi", HOOK);
    expect(calls.pop()!.body.reply_to).toEqual({ mid: PAGED });
    await sendText(SYS, LEAD, "hi", PAGED); // from before a move off Instagram Login: already the Page's id
    expect(calls.pop()!.body.reply_to).toEqual({ mid: PAGED });
    await react(SYS, LEAD, HOOK, "❤️");
    expect(calls.pop()!.body).toEqual({ recipient: { id: LEAD }, sender_action: "react", payload: { message_id: PAGED, reaction: "❤️" } });
  });

  it("a message is looked up through the Page and comes back under the id it was asked by", async () => {
    answer = () => Response.json({ id: PAGED, from: { id: LEAD } });
    expect(await fetchMessage(SYS, HOOK, "id,from")).toEqual({ id: HOOK, from: { id: LEAD } });
    expect(calls.map((c) => [c.url, c.auth])).toEqual([[`https://graph.facebook.com/v26.0/${encodeURIComponent(PAGED)}?fields=${encodeURIComponent("id,from")}`, "Bearer EAApage"]]);
  });

  it("a Facebook token that starts EAG is Unified login too", async () => {
    usePage(null);
    await graph("/me/media?fields=id", { headers: { Authorization: "Bearer EAGsys" } });
    await graph("/me/media?fields=id", { headers: { Authorization: "Bearer IGAAtok" } });
    expect(calls.map((c) => c.url)).toEqual([`https://graph.facebook.com/v26.0/${ACCT}/media?fields=id`, "https://graph.instagram.com/v26.0/me/media?fields=id"]);
  });

  it("without a Page, or on Instagram Login, everything goes as before", async () => {
    await sendText("IGAAtok", LEAD, "hi"); // an Instagram Login token never takes the Page route
    usePage(null);
    await sendText(SYS, LEAD, "hi", HOOK);
    answer = () => Response.json({ id: HOOK });
    await fetchMessage(SYS, HOOK, "id");
    expect(calls.map((c) => [c.url, c.auth])).toEqual([
      ["https://graph.instagram.com/v26.0/me/messages", "Bearer IGAAtok"],
      [`https://graph.facebook.com/v26.0/${ACCT}/messages`, "Bearer EAAsys"],
      [`https://graph.facebook.com/v26.0/${encodeURIComponent(HOOK)}?fields=id`, "Bearer EAAsys"],
    ]);
    expect(calls[1].body.reply_to).toEqual({ mid: HOOK });
  });

  it("a Page token Meta no longer takes is forgotten: the next message goes on the account, and the cron asks for a new one", async () => {
    const d1 = makeD1();
    await db.setSetting(d1, "page_token", PAGE.token);
    useMetaState(d1, null, null, SYS);
    answer = (c) => (c.auth === "Bearer EAApage" ? Response.json({ error: { message: "Error validating access token", code: 190 } }, { status: 400 }) : undefined);
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/code 190/);
    expect(await db.getSetting(d1, "page_token")).toBe("");
    expect(await sendText(SYS, LEAD, "b")).toBe(HOOK);
    expect(calls.map((c) => [c.url, c.auth])).toEqual([
      ["https://graph.facebook.com/v26.0/me/messages", "Bearer EAApage"],
      [`https://graph.facebook.com/v26.0/${ACCT}/messages`, "Bearer EAAsys"],
    ]);
  });
});

describe("each budget has its own hold under Unified login", () => {
  const LIMIT = (code: number, c: Call, headers = usageOf(c)) => Response.json({ error: { message: "(#4) Application request limit reached", code } }, { status: 403, headers });
  const read = () => graph("/me/media?fields=id", sys);
  const held = async (d1: D1Database) => {
    const h = JSON.parse((await db.getSetting(d1, "meta_hold")) ?? "{}") as Record<string, { until: number }>;
    return Object.keys(h).filter((k) => h[k].until > Date.now()).sort();
  };

  it("lookups running out (the app's own budget) stop lookups only: messages and reads go on", async () => {
    const d1 = makeD1();
    useMetaState(d1, null, null, SYS);
    answer = (c) => (c.url.includes("fields=name,username") ? LIMIT(4, c) : undefined);
    expect(await fetchProfile(SYS, LEAD)).toEqual({ username: null, name: null, pic: null });
    expect(await held(d1)).toEqual(["app"]);
    expect([metaHeld(), metaHeld(T0, "lookup"), metaHeld(T0, "read")]).toEqual([false, true, false]);
    calls = [];
    await fetchProfile(SYS, LEAD); // held: Meta isn't asked again
    expect(calls).toHaveLength(0);
    expect(await sendText(SYS, LEAD, "still sends")).toBe(HOOK);
    await read();
    expect(calls).toHaveLength(2);
  });

  it("the Page's budget running out stops messages only", async () => {
    const d1 = makeD1();
    useMetaState(d1, null, null, SYS);
    answer = (c) => (c.url.endsWith("/messages") ? LIMIT(80006, c) : undefined);
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/code 80006/);
    expect(await held(d1)).toEqual(["pg"]);
    expect([metaHeld(), metaHeld(T0, "lookup"), metaHeld(T0, "read")]).toEqual([true, false, false]);
    await expect(sendText(SYS, LEAD, "b")).rejects.toThrow(/held by FewChat/);
    await read();
    expect((await fetchProfile(SYS, LEAD)).username).toBeNull(); // asked, and answered (the stub has no name)
    expect(calls.map((c) => c.url.split("?")[0].split("/").pop())).toEqual(["messages", "media", LEAD]);
  });

  it("with no Page, messages come out of the app's own budget, the one lookups share; reads are apart", async () => {
    usePage(null);
    const d1 = makeD1();
    useMetaState(d1, null, null, SYS);
    answer = (c) => (c.url.endsWith("/messages") ? LIMIT(4, c) : undefined);
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/code 4/);
    expect(await held(d1)).toEqual(["app"]);
    expect([metaHeld(), metaHeld(T0, "lookup"), metaHeld(T0, "read")]).toEqual([true, true, false]);
    await read();
    expect(calls).toHaveLength(2);
  });

  it("a refused message holds messages whatever usage header the refusal carries", async () => {
    usePage(null);
    const d1 = makeD1();
    useMetaState(d1, null, null, SYS);
    answer = (c) => (c.url.endsWith("/messages") ? LIMIT(4, c, buc(ACCT, "instagram", 100)) : undefined); // the account's header on a message
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/code 4/);
    expect(await held(d1)).toEqual(["app"]);
    await expect(sendText(SYS, LEAD, "b")).rejects.toThrow(/held by FewChat/); // stopped here, not sent on to Meta
    expect(calls).toHaveLength(1);
  });

  it("...and through the Page too", async () => {
    useMetaState(makeD1(), null, null, SYS);
    answer = (c) => (c.url.endsWith("/messages") ? LIMIT(4, c, APP_USAGE) : undefined); // the app's header on a Page message
    await expect(sendText(SYS, LEAD, "c")).rejects.toThrow(/code 4/);
    expect([metaHeld(), metaHeld(T0, "lookup"), metaHeld(T0, "read")]).toEqual([true, false, false]);
  });

  it("a nearly used budget is busy for its own calls, not for the others", async () => {
    useMetaState(makeD1(), null, null, SYS);
    answer = (c) => (c.url.includes("fields=name,username") ? Response.json({ username: "sam" }, { headers: { "x-app-usage": JSON.stringify({ call_count: 40, total_time: 81, total_cputime: 0 }) } }) : undefined);
    await fetchProfile(SYS, LEAD);
    expect([metaBusy(), metaBusy(T0, "lookup"), metaBusy(T0, "read")]).toEqual([false, true, false]);
    await sendText(SYS, LEAD, "hi"); // the Page's own reading (1%) says nothing about the lookups'
    await read();
    expect([metaBusy(), metaBusy(T0, "lookup"), metaBusy(T0, "read")]).toEqual([false, true, false]);
    answer = (c) => (c.url.includes("/media") ? Response.json({ data: [] }, { headers: buc(ACCT, "instagram", 83) }) : undefined);
    await read(); // the account's budget nearly used: reads wait, messages don't
    expect([metaBusy(), metaBusy(T0, "read")]).toEqual([false, true]);
    vi.setSystemTime(T0 + 6 * MIN);
    expect([metaBusy(T0 + 6 * MIN, "lookup"), metaBusy(T0 + 6 * MIN, "read")]).toEqual([false, false]);
  });
});

describe("the Page is found and kept by the Worker", () => {
  function makeEnv(): Env {
    return {
      DB: makeD1(),
      OPENAI_API_KEY: "test",
      MANYCHAT_API_KEY: "",
      INBOUND_SECRET: "s",
      ADMIN_PASSWORD: "pw",
      REVIEW_PASSWORD: "rv",
      AI: {} as Ai,
      SKOOL_LINK: "https://example.com",
      AUTOPILOT: "false",
      REPLY_DELAY_MIN_S: "60",
      REPLY_DELAY_MAX_S: "240",
      TRANSPORT: "meta",
      META_IG_APP_ID: "1234567890",
      META_APP_SECRET: "appsecret",
      META_VERIFY_TOKEN: "vt",
      META_LOGIN_CONFIG_ID: "cfg42",
    };
  }
  async function cron(env: Env) {
    const jobs: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => void jobs.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext);
    await Promise.all(jobs);
  }
  let pages: object[] = [];
  beforeEach(() => {
    usePage(null);
    pages = [{ id: "777", access_token: "EAAother", instagram_business_account: { id: "17841499999999999" } }, { id: PAGE.id, access_token: PAGE.token, instagram_business_account: { id: ACCT } }];
    answer = (c) => (c.url.includes("/me/assigned_pages") ? Response.json({ data: pages }) : undefined);
  });
  const asked = () => calls.filter((c) => c.url.includes("/me/assigned_pages")).length;

  it("an install connected before the Page route gets its Page from the cron, and messages take it from then on", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "ig_token", SYS);
    await db.setSetting(env.DB, "ig_account_id", ACCT);
    await cron(env);
    expect([await db.getSetting(env.DB, "page_id"), await db.getSetting(env.DB, "page_token")]).toEqual([PAGE.id, PAGE.token]); // the Page of this account, not the other one
    await cron(env); // every entry point reads it
    calls = [];
    await sendText(SYS, LEAD, "hi");
    expect([calls[0].url, calls[0].auth]).toEqual(["https://graph.facebook.com/v26.0/me/messages", "Bearer EAApage"]);
    expect(asked()).toBe(0); // known: Meta isn't asked again

    await db.setSetting(env.DB, "page_route", "off"); // the switch back
    await cron(env);
    calls = [];
    await sendText(SYS, LEAD, "hi");
    expect([calls[0].url, calls[0].auth]).toEqual([`https://graph.facebook.com/v26.0/${ACCT}/messages`, "Bearer EAAsys"]);
  });

  it("a login that didn't share the Page is asked about again every 10 minutes, not every minute", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "ig_token", SYS);
    await db.setSetting(env.DB, "ig_account_id", ACCT);
    pages = [];
    await cron(env);
    await cron(env);
    expect(asked()).toBe(1);
    expect(await db.getSetting(env.DB, "page_token")).toBeNull();
    vi.setSystemTime(T0 + 11 * MIN);
    pages = [{ id: PAGE.id, access_token: PAGE.token, instagram_business_account: { id: ACCT } }];
    await cron(env);
    expect(await db.getSetting(env.DB, "page_token")).toBe(PAGE.token);
  });

  it("an install on Instagram Login never asks", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "ig_token", "IGAAtok");
    await db.setSetting(env.DB, "ig_account_id", ACCT);
    await cron(env);
    expect(asked()).toBe(0);
  });
});

describe("refusals callers tell by their words", () => {
  const refuse = (message: string, error_subcode: number) => Response.json({ error: { message, code: 100, error_subcode } }, { status: 400 });

  it("too many new conversations reads as 'thread does not exist' however the Page words it (the comment queue goes by that)", async () => {
    answer = () => refuse("Cannot start a conversation with this person right now", 2534001);
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/instagram 400 code 100: Cannot start a conversation with this person right now \(the thread does not exist\)/);
    answer = () => refuse("The thread owner has archived or deleted this conversation, or the thread does not exist.", 2534001);
    await expect(sendText(SYS, LEAD, "a")).rejects.toThrow(/or the thread does not exist\.$/); // already says it: untouched
  });

  it("a message the other login's app sent for us comes back under the webhooks' id too", async () => {
    useOtherToken("IGAAold");
    answer = (c) => (c.auth === "Bearer EAApage" ? refuse("The action is invalid as it's not the thread owner", 2534037) : Response.json({ recipient_id: LEAD, message_id: PAGED }));
    expect(await sendText(SYS, LEAD, "a")).toBe(HOOK);
    expect(calls.map((c) => c.auth)).toEqual(["Bearer EAApage", "Bearer IGAAold"]);
    useOtherToken(null);
  });
});

describe("the budget that answered is the one that's held", () => {
  it("a request Meta refuses outright is counted on the app's own budget: reads aren't held for it", async () => {
    const d1 = makeD1();
    useMetaState(d1, null, null, SYS);
    // A read on the account that Unified login refuses, answered by the app's own budget, which had just run out.
    answer = (c) =>
      c.url.includes("/conversations")
        ? Response.json({ error: { message: "(#4) Application request limit reached", code: 4 } }, { status: 403, headers: { "x-app-usage": JSON.stringify({ call_count: 80, total_time: 104, total_cputime: 0 }) } })
        : undefined;
    await expect(graph("/me/conversations?fields=messages{attachments}", sys)).rejects.toThrow(/code 4/);
    expect([metaHeld(), metaHeld(T0, "lookup"), metaHeld(T0, "read")]).toEqual([false, true, false]);
    expect([metaBusy(T0, "lookup"), metaBusy(T0, "read")]).toEqual([true, false]);
    await graph("/me/media?fields=id", sys); // other reads go on
    expect(calls).toHaveLength(2);

    // The same refused read every minute never pushes the lookups' hold further out: it lifts when it was going to.
    const until = (JSON.parse((await db.getSetting(d1, "meta_hold"))!) as { app: { until: number } }).app.until;
    expect(until).toBe(T0 + 5 * MIN);
    for (let i = 1; i <= 4; i++) {
      vi.setSystemTime(T0 + i * MIN);
      await expect(graph("/me/conversations?fields=messages{attachments}", sys)).rejects.toThrow(/code 4/);
    }
    expect((JSON.parse((await db.getSetting(d1, "meta_hold"))!) as { app: { until: number } }).app.until).toBe(until);
    vi.setSystemTime(until + 1);
    expect(metaHeld(until + 1, "lookup")).toBe(false);
  });

  it("the missed-message sync starts on the plain fields under Unified login, which refuses the rich ones", async () => {
    const { syncRecent } = await import("../src/sync");
    const d1 = makeD1();
    await db.setSetting(d1, "ig_token", SYS);
    await db.setSetting(d1, "ig_account_id", ACCT);
    answer = (c) => (c.url.includes("/conversations") ? Response.json({ data: [] }) : undefined);
    await syncRecent({ DB: d1 } as Env, T0);
    const asked = calls.filter((c) => c.url.includes("/conversations"));
    expect(asked).toHaveLength(1);
    expect(decodeURIComponent(asked[0].url)).toContain("message,id,attachments{mime_type}}");
  });
});
