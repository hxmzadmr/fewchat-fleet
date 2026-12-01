import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1shim";
import worker from "../src/index";
import { decide } from "../src/brain";
import { decryptSecret, encryptSecret } from "../src/crypto";
import { describeImage, transcribe } from "../src/media";
import { hmacHex } from "../src/meta";
import { aiBlocker } from "../src/ready";
import { meter } from "../src/usage";
import { prefixPath, prefixUrl, rewriteResponse, stripBase } from "../src/basepath";
import { fleetQueue } from "../src/fleet_jobs";
import { noteHold } from "../src/fleet_log";
import { healthOf, nextBatch, splitByAccount, withAccount, type Account } from "../src/tenant";
import type { Env } from "../src/setter";
// @ts-expect-error untyped Node ESM provisioning script
import { appendD1Binding, encryptSecretNode, nextDbBinding, parseCreatedDbId } from "../scripts/add-account.mjs";

const ORIGIN = "https://fleet.example.com";
const FLEET_KEY = "test-fleet-master-key-32-bytes!!";
const FLEET_PASSWORD = "super-secret-fleet-pass";
const INGEST_SECRET = "ingest-secret-xyz";
const BASIC = `Basic ${btoa(`fleet:${FLEET_PASSWORD}`)}`;
const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeRegistryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(fileURLToPath(new URL("../registry.sql", import.meta.url).href), "utf8"));
  class Stmt {
    constructor(
      private sql: string,
      private params: unknown[] = [],
    ) {}
    bind(...params: unknown[]) {
      return new Stmt(this.sql, params);
    }
    rows<T>() {
      return { results: db.prepare(this.sql).all(...(this.params as never[])) as T[] };
    }
    async all<T>() {
      return this.rows<T>();
    }
    async first<T>() {
      return (db.prepare(this.sql).get(...(this.params as never[])) as T) ?? null;
    }
    async run() {
      const r = db.prepare(this.sql).run(...(this.params as never[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    }
  }
  return {
    prepare: (sql: string) => new Stmt(sql),
    batch: async (stmts: Stmt[]) => {
      db.exec("BEGIN");
      const out = stmts.map((s) => s.rows());
      db.exec("COMMIT");
      return out;
    },
  } as unknown as D1Database;
}

async function seedFleet() {
  const REGISTRY_DB = makeRegistryD1();
  const DB_01 = makeD1();
  const DB_02 = makeD1();
  const now = Date.now();

  await REGISTRY_DB.prepare(
    `INSERT INTO meta_apps (id, name, app_id, app_secret_enc, verify_token, login_config_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind("app1", "Meta App 1", "1110001", await encryptSecret(FLEET_KEY, "secret-app-1"), "verify-1", "cfg-1", now)
    .run();
  await REGISTRY_DB.prepare(
    `INSERT INTO meta_apps (id, name, app_id, app_secret_enc, verify_token, login_config_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind("app2", "Meta App 2", "2220002", await encryptSecret(FLEET_KEY, "secret-app-2"), "verify-2", null, now)
    .run();

  await REGISTRY_DB.prepare(
    `INSERT INTO accounts (slug, handle, ig_user_id, db_binding, meta_app_id, link_url, status, token_ok, sort, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', 1, ?7, ?8)`,
  )
    .bind("acct-01", "creator_one", "ig-acct-1", "DB_01", "app1", "https://example.com/one", 1, now)
    .run();
  await REGISTRY_DB.prepare(
    `INSERT INTO accounts (slug, handle, ig_user_id, db_binding, meta_app_id, link_url, status, token_ok, sort, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', 1, ?7, ?8)`,
  )
    .bind("acct-02", "creator_two", "ig-acct-2", "DB_02", "app2", "https://example.com/two", 2, now)
    .run();

  await DB_01.prepare(`INSERT INTO settings (key, value) VALUES ('ig_token', 'tok-1'), ('ig_account_id', 'ig-acct-1')`).run();
  await DB_02.prepare(`INSERT INTO settings (key, value) VALUES ('ig_token', 'tok-2'), ('ig_account_id', 'ig-acct-2')`).run();

  const env = {
    DB: DB_01,
    REGISTRY_DB,
    DB_01,
    DB_02,
    FLEET_KEY,
    FLEET_PASSWORD,
    ADMIN_PASSWORD: FLEET_PASSWORD,
    INGEST_SECRET,
    OPENAI_API_KEY: "sk-test",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    OPENAI_MODEL: "gpt-4o-mini",
    SKOOL_LINK: "https://example.com/default",
    AUTOPILOT: "false",
    TRANSPORT: "meta",
    TYPING: "false",
  } as unknown as Env & { DB_01: D1Database; DB_02: D1Database };

  return { env, REGISTRY_DB, DB_01, DB_02 };
}

async function signedWebhook(appId: string, secret: string, payload: unknown): Promise<Request> {
  const raw = JSON.stringify(payload);
  const sig = `sha256=${await hmacHex(secret, raw)}`;
  return new Request(`${ORIGIN}/meta/${appId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig },
    body: raw,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("crypto & add-account provisioning helpers", () => {
  it("encrypts and decrypts secrets across Worker and Node CLI", async () => {
    const encWorker = await encryptSecret(FLEET_KEY, "meta-app-secret-123");
    expect(encWorker.startsWith("v1:")).toBe(true);
    expect(await decryptSecret(FLEET_KEY, encWorker)).toBe("meta-app-secret-123");

    const encNode = await encryptSecretNode(FLEET_KEY, "meta-app-secret-cli");
    expect(await decryptSecret(FLEET_KEY, encNode)).toBe("meta-app-secret-cli");

    await expect(decryptSecret("wrong-key", encWorker)).rejects.toThrow();
    await expect(decryptSecret(FLEET_KEY, "bad-format")).rejects.toThrow();
  });

  it("picks next DB_NN binding, appends to wrangler.jsonc preserving comments, and parses D1 create output", () => {
    const sample = `{
  "name": "fewchat",
  "d1_databases": [
    // Stock DB
    { "binding": "DB", "database_name": "fewchat", "database_id": "00000000-0000-0000-0000-000000000000" }
  ],
  "vars": {}
}`;
    expect(nextDbBinding(sample)).toBe("DB_01");
    const withReg = appendD1Binding(sample, { binding: "REGISTRY_DB", database_name: "fewchat-registry", database_id: "11111111-1111-1111-1111-111111111111" });
    expect(withReg).toContain("// Stock DB");
    expect(withReg).toContain('"binding": "REGISTRY_DB"');
    const withOne = appendD1Binding(withReg, { binding: "DB_01", database_name: "fewchat-acct-01", database_id: "22222222-2222-2222-2222-222222222222" });
    expect(nextDbBinding(withOne)).toBe("DB_02");
    expect(() => appendD1Binding(withOne, { binding: "DB_01", database_name: "dup", database_id: "33333333-3333-3333-3333-333333333333" })).toThrow(/already has/);

    expect(parseCreatedDbId('{\n  "database_id": "a1b2c3d4-e5f6-4789-abcd-ef0123456789"\n}')).toBe("a1b2c3d4-e5f6-4789-abcd-ef0123456789");
    expect(parseCreatedDbId('database_id = "12345678-1234-1234-1234-1234567890ab"')).toBe("12345678-1234-1234-1234-1234567890ab");
  });
});

describe("OpenAI-compatible AI brain, vision, transcription & spend tracking", () => {
  it("calls OpenAI-compatible /chat/completions with json_schema, respects AI_PROFILE, and meters usage + cached tokens", async () => {
    const { env, REGISTRY_DB, DB_01 } = await seedFleet();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "custom-model",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ action: "reply", bubbles: ["hey there — welcome!"], stage: "qualify", note: "asked goal" }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const account = (await REGISTRY_DB.prepare(`SELECT * FROM accounts WHERE slug = 'acct-01'`).first<Account>())!;
    const decision = await withAccount(env, account, async (e) => {
      const scoped = {
        ...e,
        AI_PROFILE: {
          prompt_text: "CUSTOM SYSTEM PROMPT",
          knowledge_text: "CUSTOM KNOWLEDGE BASE",
          model: "custom-model",
          base_url: "https://proxy.example.com/v1/",
        },
      };
      return decide(scoped, "Alex", [{ id: 1, subscriber_id: "55", role: "lead", text: "yo", created_at: Date.now(), mid: "m1" } as never], undefined, null, null, [], "", meter(DB_01, "draft", "55"));
    });

    expect(decision.action).toBe("reply");
    expect(decision.bubbles).toEqual(["hey there, welcome!"]); // em dash cleaned
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://proxy.example.com/v1/chat/completions");
    const reqHeaders = init?.headers as Record<string, string>;
    expect(reqHeaders.Authorization).toBe("Bearer sk-test");
    expect(reqHeaders["X-OpenCodex-API-Key"]).toBe("sk-test");
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("custom-model");
    expect(body.response_format.type).toBe("json_schema");
    expect(body.messages[0].content).toBe("CUSTOM SYSTEM PROMPT");
    expect(body.messages[1].content).toBe("CUSTOM KNOWLEDGE BASE");

    const usageRow = await DB_01.prepare(`SELECT model, input_tokens, output_tokens, cache_read_tokens FROM ai_usage`).first<{
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
    }>();
    expect(usageRow).toEqual({ model: "custom-model", input_tokens: 400, output_tokens: 50, cache_read_tokens: 600 });

    const daily = await REGISTRY_DB.prepare(`SELECT ai_tokens FROM fleet_daily WHERE account_slug = 'acct-01'`).first<{ ai_tokens: number }>();
    expect(daily?.ai_tokens).toBe(1050);
  });

  it("handles model refusal as handoff, describes images via image_url, and transcribes with Whisper when enabled", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { role: "assistant", content: null, refusal: "cannot assist" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const d = await decide({ OPENAI_API_KEY: "k" }, "Sam", []);
    expect(d.action).toBe("handoff");

    // Vision image_url
    const imgBytes = new Uint8Array([137, 80, 78, 71]);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(imgBytes, { status: 200, headers: { "Content-Type": "image/png" } }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ model: "gpt-4o-mini", choices: [{ message: { content: "A screenshot of revenue." }, finish_reason: "stop" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    const desc = await describeImage({ OPENAI_API_KEY: "k" }, "https://cdn.ig/pic.png");
    expect(desc).toBe("A screenshot of revenue.");

    // Whisper transcription when OPENAI_TRANSCRIBE=true
    const audioBytes = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(audioBytes, { status: 200, headers: { "Content-Type": "audio/mp4" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: "interested in coaching" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const heard = await transcribe({ OPENAI_API_KEY: "k", OPENAI_TRANSCRIBE: "true", AI: { run: vi.fn() } as unknown as Ai }, "https://cdn.ig/vn.mp4");
    expect(heard).toBe("interested in coaching");
  });

  it("checks OPENAI_API_KEY or custom proxy and AI_PROFILE in aiBlocker", () => {
    expect(aiBlocker({ OPENAI_API_KEY: "" }, "filled prompt")).toMatch(/OPENAI_BASE_URL|OPENAI_API_KEY/);
    expect(aiBlocker({ OPENAI_API_KEY: "sk-1" }, "filled prompt")).toBeNull();
    expect(aiBlocker({ OPENAI_BASE_URL: "https://opencodex.example.com/v1" }, "filled prompt")).toBeNull();
    expect(aiBlocker({ OPENAI_API_KEY: "sk-1", AI_PROFILE: { prompt_text: "<<FILL>>", knowledge_text: "ok" } })).toMatch(/not written|isn't written/i);
    expect(aiBlocker({ OPENAI_API_KEY: "sk-1", AI_PROFILE: { prompt_text: "real prompt", knowledge_text: "real facts" } })).toBeNull();
  });
});

describe("basepath rewriting", () => {
  it("prefixes account paths only, strips prefixes on ingress, and rewrites redirects + HTML on egress", async () => {
    expect(prefixPath("/admin/inbox", "/a/acct-01")).toBe("/a/acct-01/admin/inbox");
    expect(prefixPath("/auth/start", "/a/acct-01")).toBe("/a/acct-01/auth/start");
    expect(prefixPath("/l/abc123", "/a/acct-01")).toBe("/a/acct-01/l/abc123");
    expect(prefixPath("/fleet/inbox", "/a/acct-01")).toBe("/fleet/inbox");
    expect(prefixPath("/a/acct-02/admin/dashboard", "/a/acct-01")).toBe("/a/acct-02/admin/dashboard");
    expect(prefixPath("/auth/callback", "/a/acct-01")).toBe("/auth/callback");
    expect(prefixUrl(`${ORIGIN}/admin/flows`, "/a/acct-01", ORIGIN)).toBe(`${ORIGIN}/a/acct-01/admin/flows`);

    const stripped = stripBase(new Request(`${ORIGIN}/a/acct-01/admin/inbox?q=1`), "/a/acct-01");
    expect(new URL(stripped.url).pathname).toBe("/admin/inbox");
    expect(new URL(stripped.url).search).toBe("?q=1");

    const htmlRes = new Response(
      `<!doctype html><html><head><title>x</title></head><body><a href="/admin/inbox">Inbox</a><a href="/fleet">Fleet</a><a href="/a/acct-02/admin/dashboard">@two</a><form action="/admin/ai/toggle"></form></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
    const out = await rewriteResponse(htmlRes, "/a/acct-01", ORIGIN);
    const text = await out.text();
    expect(text).toContain('var B="/a/acct-01"');
    expect(text).toContain("window.FC_BASE=B");
    expect(text).toContain('href="/a/acct-01/admin/inbox"');
    expect(text).toContain('action="/a/acct-01/admin/ai/toggle"');
    expect(text).toContain('href="/fleet"');
    expect(text).toContain('href="/a/acct-02/admin/dashboard"');

    const redir = await rewriteResponse(Response.redirect(`${ORIGIN}/admin/dashboard`, 302), "/a/acct-01", ORIGIN);
    expect(redir.headers.get("Location")).toBe(`${ORIGIN}/a/acct-01/admin/dashboard`);
  });
});

describe("multi-DB webhook routing, isolation, OAuth, queue & staggered cron", () => {
  it("verifies and routes /meta/:appId webhooks to the right account DB with zero cross-talk", async () => {
    const { env, REGISTRY_DB, DB_01, DB_02 } = await seedFleet();

    // GET handshake
    const verifyOk = await worker.fetch(new Request(`${ORIGIN}/meta/app1?hub.mode=subscribe&hub.verify_token=verify-1&hub.challenge=hello`), env, ctx);
    expect(verifyOk.status).toBe(200);
    expect(await verifyOk.text()).toBe("hello");

    const verifyBad = await worker.fetch(new Request(`${ORIGIN}/meta/app1?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=hello`), env, ctx);
    expect(verifyBad.status).toBe(403);

    // Bad signature rejected
    const badSig = await worker.fetch(await signedWebhook("app1", "wrong-secret", { object: "instagram", entry: [] }), env, ctx);
    expect(badSig.status).toBe(401);

    // Mock Meta profile + comment private reply sends
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u = String(input);
      if (u.includes("/messages")) return new Response(JSON.stringify({ message_id: "mid-out-1" }), { status: 200 });
      if (u.includes("/replies")) return new Response(JSON.stringify({ id: "rep-1" }), { status: 200 });
      return new Response(JSON.stringify({ username: "lead_alice", name: "Alice" }), { status: 200 });
    });

    // Seed a comment trigger ONLY in acct-01
    await DB_01.prepare(`INSERT INTO triggers (keyword, dm, public_reply, enabled, source, created_at) VALUES ('guide', 'here is the guide {{SKOOL_LINK}}', 'sent!', 1, 'comment', ?1)`)
      .bind(Date.now())
      .run();

    // Send a webhook on app1 containing an entry for acct-01 AND a spoofed entry for acct-02 (which belongs to app2)
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "ig-acct-1",
          messaging: [
            {
              sender: { id: "lead-900" },
              recipient: { id: "ig-acct-1" },
              timestamp: Date.now(),
              message: { mid: "mid-in-1", text: "hey how much is it?" },
            },
          ],
          changes: [
            {
              field: "comments",
              value: { id: "cmt-1", from: { id: "lead-901", username: "bob_c" }, media: { id: "media-1" }, text: "GUIDE please" },
            },
          ],
        },
        {
          id: "ig-acct-2",
          messaging: [
            {
              sender: { id: "lead-999" },
              recipient: { id: "ig-acct-2" },
              timestamp: Date.now(),
              message: { mid: "mid-spoof", text: "should be dropped on app1" },
            },
          ],
        },
      ],
    };

    const res = await worker.fetch(await signedWebhook("app1", "secret-app-1", payload), env, ctx);
    expect(res.status).toBe(200);

    // acct-01 received both the DM and the comment
    const l1 = await DB_01.prepare(`SELECT subscriber_id, text FROM messages WHERE subscriber_id = 'lead-900'`).first<{ subscriber_id: string; text: string }>();
    expect(l1?.text).toBe("hey how much is it?");
    const c1 = await DB_01.prepare(`SELECT status FROM comments WHERE comment_id = 'cmt-1'`).first<{ status: string }>();
    expect(c1?.status).toBe("sent");

    // acct-02 received NOTHING (wrong Meta app)
    const l2 = await DB_02.prepare(`SELECT COUNT(*) n FROM leads`).first<{ n: number }>();
    expect(l2?.n).toBe(0);

    // REGISTRY_DB mirrors both the DM thread and the comment + sent DM
    const ft = await REGISTRY_DB.prepare(`SELECT account_slug, subscriber_id, last_message, unread FROM fleet_threads WHERE subscriber_id = 'lead-900'`).first<{
      account_slug: string;
      subscriber_id: string;
      last_message: string;
      unread: number;
    }>();
    expect(ft).toEqual({ account_slug: "acct-01", subscriber_id: "lead-900", last_message: "hey how much is it?", unread: 1 });

    const ce = await REGISTRY_DB.prepare(`SELECT status, trigger_keyword FROM fleet_events WHERE kind = 'comment' AND ref = 'cmt-1'`).first<{ status: string; trigger_keyword: string }>();
    expect(ce).toEqual({ status: "sent", trigger_keyword: "guide" });
  });

  it("sets fleet_acct cookie on /a/:slug/auth/start and keeps per-account console isolated with sidebar", async () => {
    const { env } = await seedFleet();

    const startRes = await worker.fetch(new Request(`${ORIGIN}/a/acct-01/auth/start`, { headers: { Authorization: BASIC } }), env, ctx);
    expect(startRes.status).toBe(302);
    expect(startRes.headers.get("Location")).toContain(encodeURIComponent(`${ORIGIN}/auth/callback`));
    const cookies = startRes.headers.getSetCookie ? startRes.headers.getSetCookie().join("; ") : (startRes.headers.get("Set-Cookie") ?? "");
    expect(cookies).toContain("fleet_acct=acct-01");
    expect(cookies).toContain("dms_oauth=");

    const dash = await worker.fetch(new Request(`${ORIGIN}/a/acct-01/admin/dashboard`, { headers: { Authorization: BASIC } }), env, ctx);
    expect(dash.status).toBe(200);
    const html = await dash.text();
    expect(html).toContain("@creator_one");
    expect(html).toContain("@creator_two");
    expect(html).toContain('href="/fleet"');
    expect(html).toContain('href="/a/acct-01/admin/inbox"');
    expect(html).toContain('href="/a/acct-02/admin/dashboard"');
  });

  it("routes queued jobs to the right account DB and rotates cron batches round-robin", async () => {
    const { env, REGISTRY_DB, DB_01, DB_02 } = await seedFleet();
    const now = Date.now();
    await DB_02.prepare(`INSERT INTO leads (subscriber_id, username, ai_on, last_inbound_at, created_at) VALUES ('sub-2', 'bob2', 1, ?1, ?1)`).bind(now).run();
    await DB_02.prepare(
      `INSERT INTO drafts (id, subscriber_id, after_message_id, action, bubbles, stage, note, status, created_at) VALUES (7, 'sub-2', 0, 'reply', '["hi from acct-02"]', 'lead', '', 'pending', ?1)`,
    )
      .bind(now - 5_000)
      .run();

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message_id: "mid-q-1" }), { status: 200 }));
    const ack = vi.fn();
    const retry = vi.fn();
    await fleetQueue(
      {
        messages: [{ body: { accountSlug: "acct-02", job: { draft_id: 7 } }, ack, retry }],
      } as unknown as MessageBatch<unknown>,
      env,
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalled();
    const sent = await DB_02.prepare(`SELECT status FROM drafts WHERE id = 7`).first<{ status: string }>();
    expect(sent?.status).toBe("sent");
    const db1Msgs = await DB_01.prepare(`SELECT COUNT(*) n FROM messages`).first<{ n: number }>();
    expect(db1Msgs?.n).toBe(0);

    // Round-robin cron batching across 5 accounts (batch size 2)
    for (let i = 3; i <= 5; i++) {
      await REGISTRY_DB.prepare(
        `INSERT INTO accounts (slug, handle, db_binding, meta_app_id, status, sort, created_at) VALUES (?1, ?2, ?3, 'app1', 'active', ?4, ?5)`,
      )
        .bind(`acct-0${i}`, `h${i}`, `DB_0${i}`, i, now)
        .run();
    }
    const b1 = (await nextBatch(env, 2)).map((a) => a.slug);
    const b2 = (await nextBatch(env, 2)).map((a) => a.slug);
    const b3 = (await nextBatch(env, 2)).map((a) => a.slug);
    expect(b1).toEqual(["acct-01", "acct-02"]);
    expect(b2).toEqual(["acct-03", "acct-04"]);
    expect(b3).toEqual(["acct-05", "acct-01"]);

    // splitByAccount & healthOf
    const parts = splitByAccount({ object: "instagram", entry: [{ id: "1", a: 1 }, { id: "2", a: 2 }, { id: "1", a: 3 }] });
    expect((parts.get("1") as { entry: unknown[] }).entry.length).toBe(2);
    expect((parts.get("2") as { entry: unknown[] }).entry.length).toBe(1);
    const baseAcct = (await REGISTRY_DB.prepare(`SELECT * FROM accounts WHERE slug = 'acct-01'`).first<Account>())!;
    expect(healthOf(baseAcct, now)).toBe("ok");
    expect(healthOf({ ...baseAcct, rate_limited_until: now + 60_000 }, now)).toBe("held");
    expect(healthOf({ ...baseAcct, token_ok: 0 }, now)).toBe("error");
    expect(healthOf({ ...baseAcct, status: "paused" }, now)).toBe("paused");
  });
});

describe("Fleet UI: auth, overview, unified inbox, live activity, templates & external ingest", () => {
  it("protects /fleet with login cookie, renders overview, inbox + manual reply, activity tabs, templates clone & /fleet/ingest", async () => {
    const { env, REGISTRY_DB, DB_01, DB_02 } = await seedFleet();
    const now = Date.now();

    // Unauthenticated redirects to /fleet/login
    const unauth = await worker.fetch(new Request(`${ORIGIN}/fleet`), env, ctx);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("Location")).toContain("/fleet/login");

    // POST /fleet/login issues signed fleet_session cookie
    const loginForm = new FormData();
    loginForm.set("password", FLEET_PASSWORD);
    loginForm.set("next", "/fleet");
    const loginRes = await worker.fetch(new Request(`${ORIGIN}/fleet/login`, { method: "POST", body: loginForm }), env, ctx);
    expect(loginRes.status).toBe(303);
    const cookie = (loginRes.headers.get("Set-Cookie") ?? "").split(";")[0];
    expect(cookie).toMatch(/^fleet_session=/);

    // Overview loads with both accounts
    const ov = await worker.fetch(new Request(`${ORIGIN}/fleet`, { headers: { Cookie: cookie } }), env, ctx);
    expect(ov.status).toBe(200);
    const ovHtml = await ov.text();
    expect(ovHtml).toContain("@creator_one");
    expect(ovHtml).toContain("@creator_two");
    expect(ovHtml).toContain("/meta/app1");

    // Seed a thread in acct-01 and reply via Unified Inbox (should send & auto-pause AI)
    await DB_01.prepare(`INSERT INTO leads (subscriber_id, username, status, last_inbound_at, created_at) VALUES ('lead-7', 'jess', 'active', ?1, ?1)`).bind(now).run();
    await DB_01.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at) VALUES ('lead-7', 'lead', 'tell me more', ?1)`).bind(now).run();
    await REGISTRY_DB.prepare(
      `INSERT INTO fleet_threads (account_slug, subscriber_id, username, last_message, last_role, unread, updated_at) VALUES ('acct-01', 'lead-7', 'jess', 'tell me more', 'lead', 1, ?1)`,
    )
      .bind(now)
      .run();

    const inboxView = await worker.fetch(new Request(`${ORIGIN}/fleet/inbox/acct-01/lead-7`, { headers: { Cookie: cookie } }), env, ctx);
    expect(inboxView.status).toBe(200);
    const inboxHtml = await inboxView.text();
    expect(inboxHtml).toContain("tell me more");
    expect(inboxHtml).toContain("via @creator_one");

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message_id: "mid-manual-1" }), { status: 200 }));
    const replyForm = new FormData();
    replyForm.set("text", "manual answer from fleet");
    replyForm.set("pause", "1");
    const replyRes = await worker.fetch(
      new Request(`${ORIGIN}/fleet/inbox/acct-01/lead-7/reply`, { method: "POST", headers: { Cookie: cookie }, body: replyForm }),
      env,
      ctx,
    );
    expect(replyRes.status).toBe(303);
    const leadAfter = await DB_01.prepare(`SELECT status, paused_reason FROM leads WHERE subscriber_id = 'lead-7'`).first<{ status: string; paused_reason: string }>();
    expect(leadAfter).toEqual({ status: "paused", paused_reason: "manual_reply" });

    // Record a rate-limit hold & verify Live Activity tabs
    const acct1 = (await REGISTRY_DB.prepare(`SELECT * FROM accounts WHERE slug = 'acct-01'`).first<Account>())!;
    await withAccount(env, acct1, async () => noteHold("send", now + 15 * 60_000, now));

    const sentTab = await worker.fetch(new Request(`${ORIGIN}/fleet/activity?tab=sent`, { headers: { Cookie: cookie } }), env, ctx);
    expect(await sentTab.text()).toContain("manual answer from fleet");

    const errTab = await worker.fetch(new Request(`${ORIGIN}/fleet/activity?tab=errors`, { headers: { Cookie: cookie } }), env, ctx);
    expect(await errTab.text()).toContain("Meta rate-limit holds");

    // Master Flows: create AI profile + assign to acct-01
    const profForm = new FormData();
    profForm.set("name", "Fitness Setter");
    profForm.set("model", "gpt-4o-mini");
    profForm.set("prompt_text", "You are a fitness setter.");
    profForm.set("knowledge_text", "Coaching is $200/mo.");
    profForm.append("accounts", "acct-01");
    const profRes = await worker.fetch(new Request(`${ORIGIN}/fleet/templates/profile`, { method: "POST", headers: { Cookie: cookie }, body: profForm }), env, ctx);
    expect(profRes.status).toBe(303);
    const acct1After = await REGISTRY_DB.prepare(`SELECT ai_profile_id FROM accounts WHERE slug = 'acct-01'`).first<{ ai_profile_id: number | null }>();
    expect(acct1After?.ai_profile_id).toBeGreaterThan(0);

    // Master Flows: capture flow from acct-01 (with post-specific media_id) and push to acct-02
    const trig = await DB_01.prepare(
      `INSERT INTO triggers (source, keyword, name, dm, public_reply, media_id, enabled, created_at) VALUES ('comment', 'plan', 'Plan Flow', 'Check this out!', 'Sent!', 'post-999', 1, ?1) RETURNING id`,
    )
      .bind(now)
      .first<{ id: number }>();
    const capForm = new FormData();
    capForm.set("source", "acct-01");
    capForm.set("trigger_id", String(trig!.id));
    capForm.set("name", "Master Plan Flow");
    capForm.append("targets", "acct-02");
    capForm.set("publish", "1");
    const capRes = await worker.fetch(new Request(`${ORIGIN}/fleet/templates/capture`, { method: "POST", headers: { Cookie: cookie }, body: capForm }), env, ctx);
    expect(capRes.status).toBe(303);
    const cloned = await DB_02.prepare(`SELECT name, keyword, media_id, enabled FROM triggers`).first<{ name: string; keyword: string; media_id: string | null; enabled: number }>();
    expect(cloned).toEqual({ name: "Master Plan Flow", keyword: "plan", media_id: null, enabled: 1 });

    // External ingest endpoint: unauthorized rejected, valid payload logs into Unified Inbox & Activity
    const badIngest = await worker.fetch(
      new Request(`${ORIGIN}/fleet/ingest`, { method: "POST", headers: { Authorization: "Bearer nope", "Content-Type": "application/json" }, body: JSON.stringify({}) }),
      env,
      ctx,
    );
    expect(badIngest.status).toBe(401);

    const goodIngest = await worker.fetch(
      new Request(`${ORIGIN}/fleet/ingest`, {
        method: "POST",
        headers: { "X-Ingest-Secret": INGEST_SECRET, "Content-Type": "application/json" },
        body: JSON.stringify({
          events: [
            { account: "acct-02", kind: "dm_in", source: "tiktok", subscriber_id: "tt-42", username: "tt_user", text: "from tiktok!" },
            { account: "acct-02", kind: "dm_out", source: "cold_outbound", subscriber_id: "tt-42", username: "tt_user", text: "hey thanks!", status: "sent" },
          ],
        }),
      }),
      env,
      ctx,
    );
    expect(goodIngest.status).toBe(200);
    const ingestJson = (await goodIngest.json()) as { ok: boolean; recorded: number };
    expect(ingestJson).toEqual({ ok: true, recorded: 2, errors: [] });
    const ttThread = await REGISTRY_DB.prepare(`SELECT last_message, last_role FROM fleet_threads WHERE account_slug = 'acct-02' AND subscriber_id = 'tt-42'`).first<{
      last_message: string;
      last_role: string;
    }>();
    expect(ttThread).toEqual({ last_message: "hey thanks!", last_role: "bot" });
  });
});
