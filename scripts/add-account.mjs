#!/usr/bin/env node
// Provision the central REGISTRY_DB, Meta Developer Apps, or a new per-account D1 database in one command.
//
// Usage:
//   node scripts/add-account.mjs --registry-init [--name fewchat-registry] [--local]
//   node scripts/add-account.mjs --meta-app app1 --app-id 12345 --app-secret SECRET --verify-token VERIFY [--name "Meta App 1"] [--login-config-id 999] [--fleet-key KEY] [--local]
//   node scripts/add-account.mjs acct-01 --handle myhandle --app app1 [--binding DB_01] [--db-name fewchat-acct-01] [--link https://...] [--profile 1] [--no-deploy] [--local]

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_PATH = join(ROOT, "wrangler.jsonc");
const ENV_PATH = join(ROOT, ".env");
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const APP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const BINDING_RE = /^DB_\d{2,}$/;

export const sqlLiteral = (v) => (v == null ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { flags, positionals };
}

// Strip // and /* */ comments while preserving strings so we can inspect wrangler.jsonc safely.
export function stripJsonc(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function existingBindings(jsoncText) {
  const parsed = JSON.parse(stripJsonc(jsoncText));
  return Array.isArray(parsed.d1_databases) ? parsed.d1_databases : [];
}

export function nextDbBinding(jsoncText) {
  const used = new Set(existingBindings(jsoncText).map((d) => d.binding));
  for (let n = 1; n <= 999; n++) {
    const name = `DB_${String(n).padStart(2, "0")}`;
    if (!used.has(name)) return name;
  }
  throw new Error("no free DB_NN binding available");
}

// Append a new D1 binding to wrangler.jsonc's `d1_databases` array while preserving existing comments and formatting.
export function appendD1Binding(jsoncText, entry) {
  const existing = existingBindings(jsoncText);
  if (existing.some((d) => d.binding === entry.binding)) {
    throw new Error(`wrangler.jsonc already has a D1 binding named ${entry.binding}`);
  }
  const keyMatch = /"d1_databases"\s*:\s*\[/.exec(jsoncText);
  if (!keyMatch) throw new Error('wrangler.jsonc has no "d1_databases" array');
  const openIdx = keyMatch.index + keyMatch[0].length - 1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let closeIdx = -1;
  for (let i = openIdx; i < jsoncText.length; i++) {
    const c = jsoncText[i];
    const n = jsoncText[i + 1];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < jsoncText.length && jsoncText[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < jsoncText.length && !(jsoncText[i] === "*" && jsoncText[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) throw new Error('unterminated "d1_databases" array in wrangler.jsonc');

  const before = jsoncText.slice(0, closeIdx);
  const after = jsoncText.slice(closeIdx);
  const line = `    { "binding": ${JSON.stringify(entry.binding)}, "database_name": ${JSON.stringify(entry.database_name)}, "database_id": ${JSON.stringify(entry.database_id)} }`;

  // Find the last non-whitespace / non-comment token inside the array to see if a trailing comma is needed.
  const inner = before.slice(openIdx + 1);
  const strippedInner = stripJsonc(inner).trim();
  if (!strippedInner) {
    return `${before.trimEnd()}\n${line}\n  ${after}`;
  }
  const lastBrace = before.lastIndexOf("}");
  if (lastBrace < openIdx) {
    return `${before.trimEnd()}\n${line}\n  ${after}`;
  }
  const between = before.slice(lastBrace + 1);
  const needsComma = !between.includes(",");
  const updatedBefore = needsComma ? `${before.slice(0, lastBrace + 1)},${between}` : before;
  return `${updatedBefore.replace(/\s*$/, "")}\n${line}\n  ${after}`;
}

// Parse `database_id` from `npx wrangler d1 create <name>` output (JSON or human-readable).
export function parseCreatedDbId(output) {
  const m =
    output.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i) ??
    output.match(/database_id\s*=\s*"([0-9a-f-]{36})"/i) ??
    output.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
  if (!m) throw new Error(`could not parse database_id from wrangler output:\n${output}`);
  return m[1];
}

// Matches src/crypto.ts byte-for-byte: AES-256-GCM with SHA-256(fleetKey), 12-byte IV -> "v1:<iv b64>:<ct b64>".
export async function encryptSecretNode(fleetKey, plain) {
  if (!fleetKey) throw new Error("FLEET_KEY is required (pass --fleet-key, set FLEET_KEY in env, or add it to .env)");
  const enc = new TextEncoder();
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(fleetKey));
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain)));
  return `v1:${Buffer.from(iv).toString("base64")}:${Buffer.from(ct).toString("base64")}`;
}

function readDotEnv() {
  if (!existsSync(ENV_PATH)) return {};
  const out = {};
  for (const line of readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

function workerOrigin() {
  const brand = join(ROOT, "src", "brand.ts");
  if (existsSync(brand)) {
    const m = readFileSync(brand, "utf8").match(/export const ORIGIN\s*=\s*"([^"]+)"/);
    if (m && !m[1].includes("REPLACE_")) return m[1].replace(/\/+$/, "");
  }
  return "";
}

function wrangler(args, opts = {}) {
  return execFileSync("npx", ["wrangler", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.capture ? ["inherit", "pipe", "pipe"] : "inherit",
  });
}

function d1Execute(dbName, { file, command }, local) {
  const args = ["d1", "execute", dbName, local ? "--local" : "--remote", "--yes"];
  if (file) args.push("--file", file);
  else args.push("--command", command);
  wrangler(args);
}

function registryDbName(jsoncText) {
  const hit = existingBindings(jsoncText).find((d) => d.binding === "REGISTRY_DB");
  if (!hit) throw new Error("REGISTRY_DB is not in wrangler.jsonc yet. Run: node scripts/add-account.mjs --registry-init");
  return hit.database_name;
}

function usage() {
  console.log(`FewChat Fleet provisioning CLI

Initialize central registry DB (once):
  node scripts/add-account.mjs --registry-init [--name fewchat-registry] [--local]

Add or update a Meta Developer App in REGISTRY_DB:
  node scripts/add-account.mjs --meta-app <id> --app-id <meta_app_id> --app-secret <secret> --verify-token <token> [--name "Meta App 1"] [--login-config-id <id>] [--fleet-key <key>] [--local]

Provision a new Instagram account (creates D1, updates wrangler.jsonc, migrates schema, registers account, deploys):
  node scripts/add-account.mjs <slug> --handle <ig_handle> --app <meta_app_id> [--binding DB_NN] [--db-name fewchat-<slug>] [--link https://...] [--profile <id>] [--no-deploy] [--local]
`);
}

async function initRegistry(flags) {
  const local = Boolean(flags.local);
  const dbName = typeof flags.name === "string" ? flags.name : "fewchat-registry";
  let jsonc = readFileSync(WRANGLER_PATH, "utf8");
  const existing = existingBindings(jsonc).find((d) => d.binding === "REGISTRY_DB");
  if (existing) {
    console.log(`REGISTRY_DB already bound to ${existing.database_name} (${existing.database_id}).`);
  } else {
    console.log(`Creating D1 database "${dbName}"...`);
    const out = wrangler(["d1", "create", dbName], { capture: true });
    const id = parseCreatedDbId(out);
    jsonc = appendD1Binding(jsonc, { binding: "REGISTRY_DB", database_name: dbName, database_id: id });
    writeFileSync(WRANGLER_PATH, jsonc);
    console.log(`Added REGISTRY_DB (${id}) to wrangler.jsonc.`);
  }
  const targetName = existing?.database_name ?? dbName;
  console.log(`Applying registry.sql to ${targetName} (${local ? "local" : "remote"})...`);
  d1Execute(targetName, { file: "registry.sql" }, local);
  console.log(`
Registry ready! Next steps:
  1. Set Worker secrets (once):
       npx wrangler secret put FLEET_KEY       # random 32-byte hex: openssl rand -hex 32
       npx wrangler secret put FLEET_PASSWORD  # console login password
       npx wrangler secret put OPENAI_API_KEY  # OpenAI / OpenCodex API key
  2. Register a Meta Developer App:
       node scripts/add-account.mjs --meta-app app1 --app-id <ID> --app-secret <SECRET> --verify-token <VERIFY>
  3. Add your first account:
       node scripts/add-account.mjs acct-01 --handle <ig_handle> --app app1`);
}

async function addMetaApp(flags) {
  const local = Boolean(flags.local);
  const id = String(flags["meta-app"] ?? "").trim();
  const appId = String(flags["app-id"] ?? "").trim();
  const appSecret = String(flags["app-secret"] ?? "").trim();
  const verifyToken = String(flags["verify-token"] ?? "").trim();
  const name = String(flags.name ?? id).trim();
  const loginConfigId = typeof flags["login-config-id"] === "string" ? flags["login-config-id"].trim() : null;
  if (!APP_ID_RE.test(id)) throw new Error("--meta-app must match /^[A-Za-z0-9_-]{1,40}$/");
  if (!appId || !appSecret || !verifyToken) throw new Error("--app-id, --app-secret, and --verify-token are required");

  const dotEnv = readDotEnv();
  const fleetKey = (typeof flags["fleet-key"] === "string" ? flags["fleet-key"] : "") || process.env.FLEET_KEY || dotEnv.FLEET_KEY || "";
  const encrypted = await encryptSecretNode(fleetKey, appSecret);

  const jsonc = readFileSync(WRANGLER_PATH, "utf8");
  const regDb = registryDbName(jsonc);
  const sql = `INSERT INTO meta_apps (id, name, app_id, app_secret_enc, verify_token, login_config_id, created_at)
VALUES (${sqlLiteral(id)}, ${sqlLiteral(name)}, ${sqlLiteral(appId)}, ${sqlLiteral(encrypted)}, ${sqlLiteral(verifyToken)}, ${sqlLiteral(loginConfigId || null)}, ${Date.now()})
ON CONFLICT (id) DO UPDATE SET name = excluded.name, app_id = excluded.app_id, app_secret_enc = excluded.app_secret_enc, verify_token = excluded.verify_token, login_config_id = excluded.login_config_id;`;
  d1Execute(regDb, { command: sql }, local);
  const origin = workerOrigin() || "https://<your-worker>";
  console.log(`Saved Meta app "${id}" in ${regDb}.
  Webhook callback URL: ${origin}/meta/${id}
  Deauthorize URL:      ${origin}/meta/${id}/deauthorize
  Data deletion URL:    ${origin}/meta/${id}/data-deletion
  OAuth redirect URI:   ${origin}/auth/callback`);
}

async function addAccount(slug, flags) {
  const local = Boolean(flags.local);
  const noDeploy = Boolean(flags["no-deploy"]) || local;
  const cleanSlug = String(slug ?? "").trim().toLowerCase();
  const handle = String(flags.handle ?? "").trim().replace(/^@/, "");
  const metaAppId = String(flags.app ?? flags["meta-app"] ?? "").trim();
  const linkUrl = typeof flags.link === "string" ? flags.link.trim() : null;
  const profileId = flags.profile ? Number(flags.profile) : null;

  if (!SLUG_RE.test(cleanSlug)) throw new Error(`invalid slug "${cleanSlug}": use lowercase letters, digits, and dashes`);
  if (!handle) throw new Error("--handle <ig_handle> is required");
  if (!APP_ID_RE.test(metaAppId)) throw new Error("--app <meta_app_id> is required");

  let jsonc = readFileSync(WRANGLER_PATH, "utf8");
  const regDb = registryDbName(jsonc);
  const binding = typeof flags.binding === "string" ? flags.binding.trim() : nextDbBinding(jsonc);
  if (!BINDING_RE.test(binding)) throw new Error(`--binding must look like DB_01 (got "${binding}")`);
  const dbName = typeof flags["db-name"] === "string" ? flags["db-name"].trim() : `fewchat-${cleanSlug}`;

  // 1. Create D1 database
  console.log(`1/5 Creating D1 database "${dbName}" for ${cleanSlug} (${binding})...`);
  const out = wrangler(["d1", "create", dbName], { capture: true });
  const dbId = parseCreatedDbId(out);

  // 2. Append binding to wrangler.jsonc
  console.log(`2/5 Adding ${binding} (${dbId}) to wrangler.jsonc...`);
  jsonc = appendD1Binding(jsonc, { binding, database_name: dbName, database_id: dbId });
  writeFileSync(WRANGLER_PATH, jsonc);

  // 3. Apply stock schema.sql + migrations/*.sql
  console.log(`3/5 Applying schema.sql and migrations/*.sql to ${dbName}...`);
  d1Execute(dbName, { file: "schema.sql" }, local);
  const migDir = join(ROOT, "migrations");
  if (existsSync(migDir)) {
    const files = readdirSync(migDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const f of files) {
      d1Execute(dbName, { file: join("migrations", f) }, local);
    }
  }

  // 4. Register account in REGISTRY_DB
  console.log(`4/5 Registering "${cleanSlug}" (@${handle}) in ${regDb}...`);
  const sql = `INSERT INTO accounts (slug, handle, db_binding, meta_app_id, link_url, ai_profile_id, status, sort, created_at)
VALUES (${sqlLiteral(cleanSlug)}, ${sqlLiteral(handle)}, ${sqlLiteral(binding)}, ${sqlLiteral(metaAppId)}, ${sqlLiteral(linkUrl)}, ${profileId ?? "NULL"}, 'active', (SELECT COALESCE(MAX(sort), 0) + 1 FROM accounts), ${Date.now()});`;
  d1Execute(regDb, { command: sql }, local);

  // 5. Deploy Worker
  if (noDeploy) {
    console.log("5/5 Skipping deploy (--no-deploy / --local).");
  } else {
    console.log("5/5 Deploying Worker...");
    wrangler(["deploy"]);
  }

  const origin = workerOrigin();
  const connectPath = `/a/${cleanSlug}/auth/start`;
  console.log(`
Account "${cleanSlug}" (@${handle}) provisioned!
  D1 binding:  ${binding} -> ${dbName} (${dbId})
  Console:     ${origin ? `${origin}/a/${cleanSlug}/admin/dashboard` : `/a/${cleanSlug}/admin/dashboard`}
  Connect IG:  ${origin ? `${origin}${connectPath}` : connectPath}
`);
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  if (flags.help || flags.h || (!flags["registry-init"] && !flags["meta-app"] && !positionals.length)) {
    usage();
    process.exit(flags.help || flags.h ? 0 : 1);
  }
  if (flags["registry-init"]) return initRegistry(flags);
  if (flags["meta-app"]) return addMetaApp(flags);
  return addAccount(positionals[0], flags);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
