// FewChat's console was written for the root of its own Worker: every link, form, redirect, fetch() and WebSocket in
// it says "/admin/...". In a fleet each account's console lives under /a/<slug>/, and rather than touch every page,
// the router strips the prefix on the way in (FewChat's code sees "/admin/inbox" as always) and puts it back on the
// way out: Location headers, and with HTMLRewriter every href / action / src / option value, plus a tiny script at
// the top of <head> that does the same for what the page's own scripts build at runtime (the flow builder's fetches,
// the Inbox's WebSocket and history.pushState, links created in JS). So the visual flow builder and the Inbox run
// untouched.

// Paths that belong to an account: the console, its OAuth start, its login/logout, tracked links and flow buttons.
// "/auth/callback" is shared by every account (one redirect URI per Meta app) and is never prefixed.
export const ACCOUNT_PATH = /^\/(admin(?=[/?#]|$)|auth\/(start|login)(?=[/?#]|$)|login(?=[/?#]|$)|logout(?=[/?#]|$)|l\/|f\/|manychat(?=[/?#]|$))/;

export function prefixPath(path: string, base: string): string {
  if (!base || path.startsWith(`${base}/`) || path === base) return path;
  return ACCOUNT_PATH.test(path) ? `${base}${path}` : path;
}

// A URL as written in the page or a header: relative to the root, or absolute on this Worker's origin.
export function prefixUrl(u: string, base: string, origin: string): string {
  if (!u) return u;
  if (u.startsWith("/") && !u.startsWith("//")) return prefixPath(u, base);
  if (u.startsWith(`${origin}/`)) return origin + prefixPath(u.slice(origin.length), base);
  return u;
}

// The request as FewChat's own router expects it: /a/<slug>/admin/inbox -> /admin/inbox (a bare /a/<slug> opens Home).
export function stripBase(req: Request, base: string): Request {
  const url = new URL(req.url);
  const rest = url.pathname.slice(base.length) || "/admin/dashboard";
  url.pathname = rest === "/" ? "/admin/dashboard" : rest;
  return new Request(url.toString(), req);
}

const clientShim = (base: string) =>
  `<script>(function(){var B=${JSON.stringify(base)},P=${ACCOUNT_PATH.toString()};window.FC_BASE=B;
function fx(u){if(typeof u!=="string"||!u)return u;var o=location.origin;if(u.indexOf(o+"/")===0){var r=u.slice(o.length);return r.indexOf(B+"/")===0||!P.test(r)?u:o+B+r}
if(u.charAt(0)==="/"&&u.charAt(1)!=="/"&&u.indexOf(B+"/")!==0&&P.test(u))return B+u;return u}
var F=window.fetch;window.fetch=function(i,o){return F.call(this,typeof i==="string"?fx(i):i,o)};
var W=window.WebSocket;if(W){var N=function(u,p){var m=/^(wss?:\\/\\/[^/]+)(\\/.*)$/.exec(u);if(m)u=m[1]+fx(m[2]);return p===undefined?new W(u):new W(u,p)};N.prototype=W.prototype;N.CONNECTING=0;N.OPEN=1;N.CLOSING=2;N.CLOSED=3;window.WebSocket=N}
var H=history,PS=H.pushState,RS=H.replaceState;H.pushState=function(s,t,u){return PS.call(H,s,t,u==null?u:fx(String(u)))};H.replaceState=function(s,t,u){return RS.call(H,s,t,u==null?u:fx(String(u)))};
function fixEl(e){var a=e.target&&e.target.closest&&e.target.closest("a[href],form[action]");if(!a)return;var k=a.tagName==="FORM"?"action":"href",v=a.getAttribute(k),w=fx(v);if(w!==v)a.setAttribute(k,w)}
document.addEventListener("click",fixEl,true);document.addEventListener("submit",fixEl,true);document.addEventListener("auxclick",fixEl,true)})();</script>`;

class AttrPrefix implements HTMLRewriterElementContentHandlers {
  constructor(
    private attr: string,
    private base: string,
    private origin: string,
  ) {}
  element(el: Element): void {
    const v = el.getAttribute(this.attr);
    if (v == null) return;
    const w = prefixUrl(v, this.base, this.origin);
    if (w !== v) el.setAttribute(this.attr, w);
  }
}

// The response with the account's prefix put back. Redirects always; bodies only when they're HTML.
export async function rewriteResponse(res: Response, base: string, origin: string): Promise<Response> {
  if (res.status === 101 || res.webSocket) return res; // WebSocket upgrade: hand it through as is
  const headers = new Headers(res.headers);
  const loc = headers.get("Location");
  if (loc) headers.set("Location", prefixUrl(loc, base, origin));
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  if (!(headers.get("Content-Type") ?? "").includes("text/html")) return out;
  if (typeof HTMLRewriter === "undefined") {
    // Node (tests) has no Cloudflare HTMLRewriter: rewrite the same attributes and inject the client shim.
    const html = (await out.text())
      .replace(/<head([^>]*)>/i, `<head$1>${clientShim(base)}`)
      .replace(/\b(href|action|src|data-src|value|formaction|data-href)="([^"]*)"/gi, (_, a, v) => `${a}="${prefixUrl(v, base, origin)}"`);
    headers.delete("Content-Length");
    return new Response(html, { status: out.status, statusText: out.statusText, headers });
  }
  let rw = new HTMLRewriter().on("head", {
    element(el) {
      el.prepend(clientShim(base), { html: true });
    },
  });
  for (const [sel, attr] of [
    ["a[href]", "href"],
    ["link[href]", "href"],
    ["form[action]", "action"],
    ["img[src]", "src"],
    ["img[data-src]", "data-src"],
    ["video[src]", "src"],
    ["video[data-src]", "data-src"],
    ["audio[src]", "src"],
    ["audio[data-src]", "data-src"],
    ["source[src]", "src"],
    ["source[data-src]", "data-src"],
    ["iframe[src]", "src"],
    ["option[value]", "value"],
    ["button[formaction]", "formaction"],
    ["[data-href]", "data-href"],
  ] as const) {
    rw = rw.on(sel, new AttrPrefix(attr, base, origin));
  }
  return rw.transform(out);
}
