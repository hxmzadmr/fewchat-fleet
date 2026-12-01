// Fleet: which account a piece of work runs for. One Worker serves every account (src/tenant.ts), and the code below
// it was written for one account per Worker: module-level state (Meta's rate-limit holds, the Page route, the account
// id that replaces "me" in src/meta.ts, the sync's field set in src/sync.ts) would leak from one account into another
// the moment two requests for different accounts share an isolate. So every per-account entry point (a console
// request under /a/:slug, a webhook entry, a queue job, a cron batch) runs inside `runTenant`, and that state lives in
// a bag per account (`tenantState`). Outside any tenant (a single-account install, the tests) it's one bag, exactly
// like before.
//
// No imports from the rest of src/: anything may import this without a cycle.

import { AsyncLocalStorage } from "node:async_hooks";

// What kind of message is going out, for the fleet's Sent log (fleet_events.source).
export type SendSource = "ai" | "flow" | "manual" | "comment_dm" | "broadcast" | "other";

export interface TenantContext {
  slug: string; // registry accounts.slug
  handle?: string; // the account's Instagram username (brand.ts IG_HANDLE on a single install)
  base: string; // the account's path prefix, "/a/<slug>": console links, OAuth callback, tracked links, flow buttons
  registry: D1Database | null; // REGISTRY_DB, where fleet_events / fleet_threads / fleet_daily are mirrored
  live?: DurableObjectNamespace; // LiveHub: the fleet room gets a ping for every change too
  source?: SendSource; // set around a send (withSource) so the Sent log can say what sent it
}

const als = new AsyncLocalStorage<TenantContext>();

export const tenant = (): TenantContext | null => als.getStore() ?? null;

export function runTenant<T>(ctx: TenantContext, fn: () => T): T {
  return als.run(ctx, fn);
}

// The path prefix links and redirects need: "" on a single-account install.
export const basePath = (): string => als.getStore()?.base ?? "";

// The Instagram username this request is for: the fleet account's, else the install's own (brand.ts).
export const currentHandle = (fallback: string): string => als.getStore()?.handle || fallback;

// Marks what the sends inside fn are (AI reply, flow bubble, a hand-written reply...). Outside a tenant it just runs fn.
export function withSource<T>(source: SendSource, fn: () => T): T {
  const cur = als.getStore();
  return cur ? als.run({ ...cur, source }, fn) : fn();
}

// Module state, one copy per account (and one for "no tenant"). Kept for the isolate's life like the module-level
// variables it replaces, so a rate-limit hold one request saw still stands for the next request on the same account.
const bags = new Map<string, Map<string, unknown>>();
export function tenantState<T>(key: string, init: () => T): T {
  const slug = als.getStore()?.slug ?? "";
  let bag = bags.get(slug);
  if (!bag) bags.set(slug, (bag = new Map()));
  if (!bag.has(key)) bag.set(key, init());
  return bag.get(key) as T;
}
// Tests: forget every account's state.
export const resetTenantState = () => bags.clear();
