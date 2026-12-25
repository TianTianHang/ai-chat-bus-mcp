const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

export function decodeBase64Strict(b64: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error("Invalid base64 encoding");
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function validateWebhookSecret(secret: string): Uint8Array {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) {
    throw new Error("Webhook signing secret must start with 'whsec_'");
  }
  const raw = decodeBase64Strict(secret.slice(6));
  if (raw.byteLength < 24 || raw.byteLength > 64) {
    throw new Error("Decoded webhook signing secret must be 24-64 bytes");
  }
  return raw;
}

export async function signStandardWebhook(
  secret: string,
  webhookId: string,
  timestampSeconds: number,
  bodyBytes: Uint8Array,
): Promise<string> {
  const keyBytes = validateWebhookSecret(secret);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${webhookId}.${timestampSeconds}.`);
  const payload = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
  payload.set(prefix, 0);
  payload.set(bodyBytes, prefix.byteLength);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, payload));
  return `v1,${encodeBase64(sig)}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function randomToken(prefix: string, bytes = 18): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${prefix}_${hex}`;
}

export async function signSessionCookie(passphrase: string, issuedAtMs: number): Promise<string> {
  const mac = await sha256Hex(`console_session:${issuedAtMs}:${passphrase}`);
  return `${issuedAtMs}.${mac}`;
}

export async function verifySessionCookie(cookieVal: string | null, passphrase: string): Promise<boolean> {
  if (!cookieVal) return false;
  const parts = cookieVal.split(".");
  if (parts.length !== 2) return false;
  const issuedAtMs = Number(parts[0]);
  if (!Number.isFinite(issuedAtMs)) return false;
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  if (Date.now() - issuedAtMs > maxAgeMs || issuedAtMs > Date.now() + 60_000) {
    return false;
  }
  const expected = await signSessionCookie(passphrase, issuedAtMs);
  return timingSafeEqualStrings(cookieVal, expected);
}
