// The fleet half of the sidebar, on every console page once there's a REGISTRY_DB: the fleet links (Fleet, Unified
// Inbox, Live Activity, Master Flows) at the top, and under the current account's own pages a scrolling list of every
// account with its health dot (green OK, yellow Meta rate-limit hold, red token / webhook / recent errors, gray
// paused), unread DMs and an AI pill. One registry query per page.

import { healthOf, listAccounts, type Account } from "./tenant";
import type { Env } from "./setter";
import { icon } from "./theme";

export type FleetSection = "overview" | "inbox" | "activity" | "templates" | null;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const TOP: [Exclude<FleetSection, null>, string, string, string][] = [
  ["overview", "Fleet", "/fleet", "dashboard"],
  ["inbox", "Unified Inbox", "/fleet/inbox", "chat"],
  ["activity", "Live Activity", "/fleet/activity", "megaphone"],
  ["templates", "Master Flows", "/fleet/templates", "flow"],
];

const HEALTH_TITLE = { ok: "OK", held: "Meta rate-limit hold", error: "Token, webhook or recent errors", paused: "Paused" } as const;

export function accountRow(a: Account, current: string | null, now = Date.now()): string {
  const h = healthOf(a, now);
  const on = a.slug === current;
  return `<a class="fa${on ? " on" : ""}" href="/a/${esc(a.slug)}/admin/dashboard" title="@${esc(a.handle)} · ${HEALTH_TITLE[h]}"${on ? ' aria-current="page"' : ""}>
<i class="dot ${h}" aria-label="${HEALTH_TITLE[h]}"></i><span class="l">@${esc(a.handle)}</span>${a.unread_count ? `<b class="un l">${a.unread_count > 99 ? "99+" : a.unread_count}</b>` : ""}<em class="ai l${a.ai_enabled ? " on" : ""}">AI</em></a>`;
}

export async function fleetNav(env: Env, active: FleetSection, current: string | null): Promise<{ top: string; accounts: string; count: number }> {
  const accounts = await listAccounts(env).catch(() => [] as Account[]);
  const top = TOP.map(
    ([k, label, href, ic]) =>
      `<a class="nv${k === active ? " on" : ""}" href="${href}" title="${label}"${k === active ? ' aria-current="page"' : ""}>${icon(ic, 22, 1.7)}<span class="l">${label}</span></a>`,
  ).join("");
  const rows = accounts.map((a) => accountRow(a, current)).join("");
  return {
    top: `<nav class="fl-top" aria-label="Fleet">${top}</nav>`,
    accounts: `<div class="fl-accts" aria-label="Accounts"><div class="fl-h l">Accounts <a href="/fleet/accounts/new" title="Add account">${icon("plus", 14, 2)}</a></div>${rows || '<p class="fl-none l">No accounts yet.</p>'}</div>`,
    count: accounts.length,
  };
}

// Sidebar styles, appended to the console's CSS (src/theme.ts).
export const FLEET_CSS = `
.side .fl-top{display:flex;flex-direction:column;padding:8px 8px 4px;flex:none;border-bottom:1px solid var(--line)}
.side .fl-cur{display:block;padding:10px 18px 2px;color:var(--mut);font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.side .fl-accts{flex:1;min-height:60px;overflow-y:auto;overflow-x:hidden;padding:4px 8px 8px;border-top:1px solid var(--line)}
.side .fl-h{display:flex;align-items:center;justify-content:space-between;padding:8px 10px 4px;color:var(--mut);font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;white-space:nowrap}
.side .fl-h a{color:var(--mut);display:flex}
.side .fa{display:flex;align-items:center;gap:8px;height:32px;padding:0 10px;border-radius:8px;color:var(--ink);font-size:13px;white-space:nowrap;overflow:hidden}
.side .fa:hover{background:var(--navhov);opacity:1}.side .fa.on{background:var(--navon);font-weight:600}
.side .fa .l{overflow:hidden;text-overflow:ellipsis}.side .fa span.l{flex:1;min-width:0}
.dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block;background:var(--mut)}
.dot.ok{background:var(--green)}.dot.held{background:var(--amber)}.dot.error{background:var(--red)}.dot.paused{background:var(--track)}
.side .fa .un{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--red);color:#fff;font-size:11px;line-height:18px;text-align:center;font-weight:600}
.side .fa .ai,.pill{font-style:normal;font-size:10px;font-weight:700;padding:1px 5px;border-radius:6px;border:1px solid var(--line);color:var(--mut)}
.side .fa .ai.on,.pill.on{background:color-mix(in srgb,var(--green) 18%,transparent);border-color:transparent;color:var(--green)}
.side .fl-none{color:var(--mut);font-size:12px;padding:4px 10px}
html.nav-min .side .fa{justify-content:center;padding:0}html.nav-min .side .fa .l,html.nav-min .side .fl-cur{display:none}
.tb .fl-m{display:none}
@media (max-width:760px){.side .fl-top,.side .fl-accts,.side .fl-cur{display:none}.tb .fl-m{display:inline-flex}}
`;
