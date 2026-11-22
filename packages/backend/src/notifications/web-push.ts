/**
 * Web Push from the server, over WebCrypto (docs/dev/notifications.md *Web Push*): a message encrypted for
 * a browser's subscription (RFC 8291, `aes128gcm`, RFC 8188) and the application server's identity (VAPID,
 * RFC 8292). No library: the whole of it is these few steps, and a dependency would need a full restart.
 */

export interface PushSubscriptionKeys {
  /** The subscription's P-256 public key, uncompressed, base64url. */
  p256dh: string;
  /** Its 16-byte authentication secret, base64url. */
  auth: string;
}

export interface PushSubscriptionInfo {
  endpoint: string;
  keys: PushSubscriptionKeys;
}

/** The server's VAPID key pair: the public key as browsers take it (`applicationServerKey`), the private
 * one as a JWK. */
export interface VapidKeys {
  publicKey: string;
  privateKey: JsonWebKey;
}

type Bytes = Uint8Array<ArrayBuffer>;

const RECORD_SIZE = 4096;
const encoder = new TextEncoder();
const fromB64 = (value: string): Bytes => new Uint8Array(Buffer.from(value, "base64url"));
const toB64 = (bytes: Bytes | ArrayBuffer) => Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64url");

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/** The JWK of a P-256 key from its raw public key (65 bytes) and private scalar, both base64url. */
function p256Jwk(publicKey: string, privateKey?: string): JsonWebKey {
  const raw = fromB64(publicKey);
  return { kty: "EC", crv: "P-256", x: toB64(raw.slice(1, 33)), y: toB64(raw.slice(33, 65)), ...(privateKey ? { d: privateKey } : {}) };
}

/** An ECDH key pair from its raw public key and private scalar (base64url): a sender key to encrypt with. */
export async function importEcdhKeyPair(publicKey: string, privateKey: string): Promise<CryptoKeyPair> {
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  return {
    publicKey: await crypto.subtle.importKey("jwk", p256Jwk(publicKey), algorithm, true, []),
    privateKey: await crypto.subtle.importKey("jwk", p256Jwk(publicKey, privateKey), algorithm, false, ["deriveBits"]),
  };
}

/**
 * `plaintext` encrypted for `keys` as one aes128gcm record (RFC 8291 *Section 3.4*): the header (salt, record
 * size, the sender's public key), then the ciphertext of the plaintext and its 0x02 delimiter. The salt
 * and sender key are fresh each time; a test gives its own.
 */
export async function encryptPushPayload(plaintext: Bytes, keys: PushSubscriptionKeys, fixed: { salt?: Bytes; sender?: CryptoKeyPair } = {}): Promise<Bytes> {
  const salt = fixed.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const sender = fixed.sender ?? await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const senderPublic = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const uaPublic = fromB64(keys.p256dh);
  const receiver = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: receiver }, sender.privateKey, 256));

  const keyInfo = concat(encoder.encode("WebPush: info\0"), uaPublic, senderPublic);
  const ikm = await hkdf(fromB64(keys.auth), ecdhSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = senderPublic.length;
  return concat(header, senderPublic, ciphertext);
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    publicKey: toB64(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

/** How long a VAPID token is valid: RFC 8292 allows at most 24 hours; Apple refuses ones longer than one. */
const VAPID_TOKEN_SECONDS = 12 * 3600;

/** The `Authorization` header for a push to `endpoint` (RFC 8292): `vapid t=<JWT>, k=<public key>`, the JWT
 * ES256-signed for the endpoint's origin, `subject` (a `mailto:` or `https:` URL) as its contact. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): Promise<string> {
  const head = toB64(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = toB64(encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + VAPID_TOKEN_SECONDS, sub: subject })));
  const key = await crypto.subtle.importKey("jwk", keys.privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  // WebCrypto gives ECDSA signatures as r || s, which is JWS's form.
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${toB64(signature)}, k=${keys.publicKey}`;
}

export interface WebPushOptions {
  vapid: VapidKeys;
  subject: string;
  /** Replaces a message to the same subscription the push service still holds (hashed to fit the header). */
  topic?: string;
  ttlSeconds?: number;
  signal?: AbortSignal;
}

/** Sends `message` (as JSON) to the subscription, and gives the push service's HTTP status: 201 accepted,
 * 404 or 410 the subscription is gone. Rejects only when the service cannot be reached. */
export async function sendWebPush(subscription: PushSubscriptionInfo, message: unknown, { vapid, subject, topic, ttlSeconds = 24 * 3600, signal }: WebPushOptions): Promise<number> {
  const body = await encryptPushPayload(encoder.encode(JSON.stringify(message)), subscription.keys);
  const headers: Record<string, string> = {
    Authorization: await vapidAuthorization(subscription.endpoint, vapid, subject),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttlSeconds),
    Urgency: "normal",
  };
  // RFC 8030: at most 32 characters of the URL-safe base64 alphabet.
  if (topic) headers.Topic = toB64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(topic)))).slice(0, 32);
  const response = await fetch(subscription.endpoint, { method: "POST", headers, body, signal });
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
}
