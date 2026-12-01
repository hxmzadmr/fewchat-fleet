# FewChat Fleet

Run **10–30 Instagram accounts** from a **single Cloudflare Worker** with one sidebar, a Unified Inbox, a Live Activity feed (Comments / Sent / Errors), Master Flows + in-browser AI Prompt Editor, and OpenAI-compatible AI replies — without changing FewChat's 17-table `schema.sql`.

When `REGISTRY_DB` is not bound in `wrangler.jsonc`, the Worker runs as a stock single-account FewChat install. Once `REGISTRY_DB` is bound, Fleet mode turns on automatically.

---

## Architecture

- **One Control Plane (`REGISTRY_DB`, `registry.sql`)**: stores `meta_apps` (secrets AES-256-GCM encrypted with `FLEET_KEY`), `accounts`, `ai_profiles`, `flow_templates`, and lightweight write-through mirrors (`fleet_threads`, `fleet_events`, `fleet_daily`) so every fleet page loads from **1 fast SQL query**.
- **Isolated Per-Account D1s (`DB_01` … `DB_30`)**: every account keeps FewChat's stock `schema.sql` + `migrations/` untouched.
- **Tenant Routing (`src/fleet_router.ts`, `src/tenant.ts`, `src/basepath.ts`)**:
  - `/fleet` — Fleet Overview (health dots, today's KPIs, Meta apps, AI test, Add Account)
  - `/fleet/inbox` — Unified Inbox across all accounts (filter by Account / Unread / Handoff / AI Active; reply manually and auto-pause AI)
  - `/fleet/activity` — Live Activity feed (`Comments`, `Sent`, `Errors` + active Meta rate-limit holds)
  - `/fleet/templates` — AI Profiles editor + Capture & Push flow templates across selected accounts
  - `/a/:slug/*` — Full native FewChat console scoped to that single account (Visual Flow Builder, Contacts, Inbox, Settings, OAuth connect)
  - `/meta/:app_id` — Per-Meta-App webhook router (verifies `X-Hub-Signature-256` against that app's secret, splits `entry[]` by `entry[].id`, dispatches each entry to its account DB)
  - `/auth/callback` — Shared OAuth redirect URI across all Meta Apps (account tracked via short-lived `fleet_acct` cookie)
- **Shared Queue & LiveHub (`src/fleet_jobs.ts`, `src/live.ts`)**:
  - Single queue `fewchat-send` with `{ accountSlug, job }` payloads.
  - `LiveHub` Durable Object keyed per account (`inbox:<slug>`) plus a global `"fleet"` room.
  - Staggered round-robin cron (`FLEET_CRON_BATCH`, default `5` accounts per minute).

---

## Setup

### 1. Initialize `REGISTRY_DB`

```bash
node scripts/add-account.mjs --registry-init
```

This creates `fewchat-registry` on Cloudflare D1, appends the `REGISTRY_DB` binding to `wrangler.jsonc`, and applies `registry.sql`.

### 2. Set Worker Secrets

```bash
# Random 32-byte key to encrypt Meta app secrets in REGISTRY_DB
openssl rand -hex 32 | npx wrangler secret put FLEET_KEY

# Fleet console login password (/fleet and all /a/<slug>/admin/*)
npx wrangler secret put FLEET_PASSWORD

# OpenAI or OpenCodex API key
npx wrangler secret put OPENAI_API_KEY

# Optional: secret for external tools posting to POST /fleet/ingest
openssl rand -hex 32 | npx wrangler secret put INGEST_SECRET
```

### 3. Add Meta Developer Apps

Group accounts across multiple Meta Apps (e.g., 5 accounts per Meta App on Standard Access) so accounts stay isolated:

```bash
node scripts/add-account.mjs --meta-app app1 \
  --name "Meta App 1" \
  --app-id 1234567890 \
  --app-secret YOUR_APP_SECRET \
  --verify-token YOUR_VERIFY_TOKEN \
  --login-config-id YOUR_UNIFIED_LOGIN_CONFIG_ID
```

(You can also add Meta Apps in the UI under `/fleet` → **Meta apps**.)

In Meta's App Dashboard for `app1`:
- **Webhooks Callback URL**: `https://<your-worker>/meta/app1`
- **Deauthorize Callback URL**: `https://<your-worker>/meta/app1/deauthorize`
- **Data Deletion Callback URL**: `https://<your-worker>/meta/app1/data-deletion`
- **OAuth Redirect URI (shared by all apps)**: `https://<your-worker>/auth/callback`

### 4. Provision Accounts (10 seconds per account)

```bash
node scripts/add-account.mjs acct-01 --handle your_ig_handle --app app1 --link https://your-link.com
```

This runs all 5 steps automatically:
1. `npx wrangler d1 create fewchat-acct-01`
2. Appends `{ "binding": "DB_01", "database_name": "fewchat-acct-01", "database_id": "..." }` to `wrangler.jsonc`
3. Applies `schema.sql` and `migrations/*.sql` to `DB_01`
4. Inserts `acct-01` into `REGISTRY_DB`
5. Runs `npx wrangler deploy` and prints `/a/acct-01/auth/start` to connect Instagram via OAuth

Use `--no-deploy` when onboarding a batch of accounts and deploy once at the end with `npx wrangler deploy`.

---

## AI through OpenAI or OpenCodex

FewChat talks to any OpenAI-compatible `/chat/completions` endpoint (`src/ai.ts`):

- **OpenAI**: Leave `OPENAI_BASE_URL` empty (defaults to `https://api.openai.com/v1`, model `gpt-4o-mini`) and set `OPENAI_API_KEY`. Set `OPENAI_TRANSCRIBE = "true"` in `wrangler.jsonc` if you want OpenAI Whisper (`/v1/audio/transcriptions`) before Workers AI fallback.
- **OpenCodex / custom proxy**: Set `OPENAI_BASE_URL` (e.g., `https://opencodex.example.com/v1`) and `OPENAI_MODEL` (defaults to `gpt-6-luna--fast` for non-OpenAI base URLs). Because Cloudflare Workers run on the public edge, expose a local proxy via **Cloudflare Tunnel** (`cloudflared tunnel`) or **Tailscale Funnel** — `127.0.0.1` and private tailnet addresses only work under local `wrangler dev`.
- **Per-account / per-niche personas**: Create AI profiles in `/fleet/templates` (System Prompt, Knowledge Base, Model, Base URL) and assign them to any subset of accounts — no redeploy required.

---

## External Event Ingest (`POST /fleet/ingest`)

External scripts (cold outbound DMs, TikTok inbox handlers, etc.) can log sent/received messages into the same Unified Inbox and Live Activity feed:

```bash
curl -X POST https://<your-worker>/fleet/ingest \
  -H "Authorization: Bearer $INGEST_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "account": "acct-01",
    "kind": "dm_out",
    "source": "cold_outbound",
    "subscriber_id": "998877",
    "username": "prospect",
    "text": "hey saw your post!",
    "status": "sent"
  }'
```

Send a single event object or `{ "events": [ ...up to 100 ] }`. Supported `kind` values: `dm_in`, `dm_out`, `comment`, `public_reply`, `handoff`, `error`, `rate_limit`.
