// Secrets kept in REGISTRY_DB (Meta app secrets) are encrypted with the FLEET_KEY Worker secret: AES-256-GCM, the key
// is SHA-256 of FLEET_KEY, a fresh 12-byte IV per value. Stored as "v1:<iv b64>:<ciphertext b64>". Losing FLEET_KEY
// means re-entering the app secrets (scripts/add-account.mjs --app ...), nothing else.

const enc = new TextEncoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyOf(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("FLEET_KEY is not set: add it with `npx wrangler secret put FLEET_KEY`");
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(fleetKey: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(fleetKey), enc.encode(plain)));
  return `v1:${b64(iv)}:${b64(ct)}`;
}

export async function decryptSecret(fleetKey: string, stored: string): Promise<string> {
  const [v, iv, ct] = stored.split(":");
  if (v !== "v1" || !iv || !ct) throw new Error("not an encrypted FewChat secret");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await keyOf(fleetKey), unb64(ct));
  return new TextDecoder().decode(plain);
}
