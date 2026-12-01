-- FewChat Fleet: the central registry, deployed ONLY to the REGISTRY_DB D1 database. Every account keeps its own
-- untouched FewChat database (schema.sql + migrations/, bound as DB_01 ... DB_30); this one sits in front of them:
-- which accounts exist and where their data lives, the Meta apps they're connected through, the AI profiles they
-- answer with, and lightweight mirrors of what happens in every account (fleet_threads, fleet_events, fleet_daily) so
-- the fleet-wide views load from one query instead of fanning out to 30 databases (a Worker invocation only gets 6
-- simultaneous connections).
--
-- Safe to run again: everything is IF NOT EXISTS. Apply with
--   npx wrangler d1 execute fewchat-registry --remote --file registry.sql

-- Meta Developer Apps. Several accounts can share one (e.g. 5 per app on Standard Access), and each app has its own
-- webhook URL: <worker>/meta/<id>. Secrets are encrypted with FLEET_KEY (AES-GCM, src/crypto.ts), never stored plain.
CREATE TABLE IF NOT EXISTS meta_apps (
  id TEXT PRIMARY KEY,                 -- short slug used in the webhook URL, e.g. "app1"
  name TEXT NOT NULL,
  app_id TEXT NOT NULL,                -- the Meta app's own id (META_IG_APP_ID on a single install)
  app_secret_enc TEXT NOT NULL,        -- encrypted app secret (signs webhooks + OAuth)
  verify_token TEXT NOT NULL,          -- the webhook verify token typed into the App Dashboard
  login_config_id TEXT,                -- Unified login configuration id; NULL = older Instagram Login
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  prompt_text TEXT NOT NULL DEFAULT '',     -- replaces src/prompt.ts
  knowledge_text TEXT NOT NULL DEFAULT '',  -- replaces src/knowledge.ts
  model TEXT NOT NULL DEFAULT '',           -- '' = OPENAI_MODEL
  base_url TEXT NOT NULL DEFAULT '',        -- '' = OPENAI_BASE_URL (your OpenCodex proxy)
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  slug TEXT PRIMARY KEY,               -- "acct-01": the console lives at /a/acct-01/
  handle TEXT NOT NULL,                -- Instagram username, no @
  ig_user_id TEXT,                     -- the Instagram account id webhooks carry in entry[].id (filled at connect)
  db_binding TEXT NOT NULL UNIQUE,     -- "DB_01": the wrangler.jsonc binding of its own FewChat database
  meta_app_id TEXT NOT NULL REFERENCES meta_apps (id),
  link_url TEXT,                       -- its {{SKOOL_LINK}} (overrides the wrangler var; Settings can still change it)
  ai_profile_id INTEGER REFERENCES ai_profiles (id),
  status TEXT NOT NULL DEFAULT 'active', -- active | paused (paused: webhooks acknowledged and dropped, cron skips it)
  ai_enabled INTEGER NOT NULL DEFAULT 0, -- mirror of the account's autopilot switch, for the sidebar pill
  unread_count INTEGER NOT NULL DEFAULT 0,
  rate_limited_until INTEGER NOT NULL DEFAULT 0, -- latest Meta hold (meta_hold) on any budget
  last_error TEXT,
  last_error_at INTEGER,
  token_ok INTEGER NOT NULL DEFAULT 0, -- an Instagram token is stored
  last_webhook_at INTEGER,
  last_cron_at INTEGER,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_ig ON accounts (ig_user_id) WHERE ig_user_id IS NOT NULL;

-- One row per DM conversation in every account: the Unified Inbox. Written by a small helper every time a DM arrives
-- or goes out (src/fleet_log.ts), never read back from the account databases.
CREATE TABLE IF NOT EXISTS fleet_threads (
  account_slug TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  username TEXT,
  last_message TEXT,
  last_role TEXT,                      -- lead | bot
  unread INTEGER NOT NULL DEFAULT 0,   -- lead messages since the last reply / since it was opened
  needs_handoff INTEGER NOT NULL DEFAULT 0,
  ai_enabled INTEGER NOT NULL DEFAULT 0,
  last_inbound_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_slug, subscriber_id)
);
CREATE INDEX IF NOT EXISTS fleet_threads_recent ON fleet_threads (updated_at DESC);
CREATE INDEX IF NOT EXISTS fleet_threads_account ON fleet_threads (account_slug, updated_at DESC);

-- Append-only activity log (pruned after FLEET_EVENT_DAYS, default 21): the Live Activity feed.
CREATE TABLE IF NOT EXISTS fleet_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_slug TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- comment | dm_in | dm_out | public_reply | handoff | error | rate_limit
  source TEXT,                         -- dm_out: ai | flow | manual | comment_dm | broadcast | other ; external: tiktok, cold_outbound...
  subscriber_id TEXT,
  actor_username TEXT,
  trigger_keyword TEXT,
  body TEXT,
  status TEXT,                         -- comment: new | sent | queued | repeat | ignored | failed ; dm_out: sent | failed
  error TEXT,
  ref TEXT,                            -- comment_id (comment, public_reply) or message id
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fleet_events_recent ON fleet_events (created_at DESC);
CREATE INDEX IF NOT EXISTS fleet_events_kind ON fleet_events (kind, created_at DESC);
CREATE INDEX IF NOT EXISTS fleet_events_account ON fleet_events (account_slug, created_at DESC);
-- A comment is one row whose status moves (new -> sent / queued -> sent ...), not one row per change.
CREATE UNIQUE INDEX IF NOT EXISTS fleet_events_comment ON fleet_events (account_slug, ref) WHERE kind = 'comment';
CREATE INDEX IF NOT EXISTS fleet_events_ref ON fleet_events (ref) WHERE ref IS NOT NULL;

-- Per account per UTC day: the Fleet Overview's "today" columns, kept as counters so the overview is one small read.
CREATE TABLE IF NOT EXISTS fleet_daily (
  account_slug TEXT NOT NULL,
  day TEXT NOT NULL,                   -- YYYY-MM-DD (UTC)
  comments_matched INTEGER NOT NULL DEFAULT 0,
  dms_sent INTEGER NOT NULL DEFAULT 0,
  replies_received INTEGER NOT NULL DEFAULT 0,
  link_clicks INTEGER NOT NULL DEFAULT 0,
  ai_cost_micros INTEGER NOT NULL DEFAULT 0,
  ai_tokens INTEGER NOT NULL DEFAULT 0,
  send_errors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_slug, day)
);

-- Fleet-wide key/value: the cron's round-robin cursor, the fleet login's session salt...
CREATE TABLE IF NOT EXISTS fleet_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Flow templates captured from one account, to push into others (/fleet/templates).
CREATE TABLE IF NOT EXISTS flow_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  source_slug TEXT NOT NULL,
  source_trigger_id INTEGER NOT NULL,
  payload TEXT NOT NULL,               -- JSON: the triggers row + flow_nodes + flow_edges
  created_at INTEGER NOT NULL
);
