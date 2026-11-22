/**
 * A fake Web Push service (a push service such as Apple's or Mozilla's, on a local port) and a subscriber's
 * keys, which decrypt what it received (RFC 8291), so tests check what a device would show.
 */

import type { PushSubscriptionKeys } from "../../notifications/web-push.js";

type Bytes = Uint8Array<ArrayBuffer>;

export interface PushRequest {
  path: string;
  headers: Record<string, string>;
  body: Bytes;
}

export interface FakePushService {
  /** A subscription endpoint on the service; `status` is what it answers each push to it (201 by default). */
  endpoint(name: string, status?: number): string;
  readonly requests: PushRequest[];
  /** Resolves with the next request (or one already received and not yet taken). */
  next(timeoutMs?: number): Promise<PushRequest>;
  stop(): void;
}

export function startFakePushService(): FakePushService {
  const statuses = new Map<string, number>();
  const requests: PushRequest[] = [];
  let taken = 0;
  const waiters: Array<() => void> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push({ path, headers: Object.fromEntries(req.headers), body: new Uint8Array(await req.arrayBuffer()) });
      for (const wake of waiters.splice(0)) wake();
      return new Response(null, { status: statuses.get(path) ?? 201 });
    },
  });
  return {
    endpoint(name, status) {
      if (status !== undefined) statuses.set(`/push/${name}`, status);
      return `http://127.0.0.1:${server.port}/push/${name}`;
    },
    requests,
    async next(timeoutMs = 2_000) {
      const deadline = Date.now() + timeoutMs;
      while (taken >= requests.length) {
        if (Date.now() > deadline) throw new Error("No push request arrived");
        await Promise.race([new Promise<void>(resolve => waiters.push(resolve)), Bun.sleep(Math.max(1, deadline - Date.now()))]);
      }
      return requests[taken++]!;
    },
    stop: () => void server.stop(true),
  };
}

export interface Subscriber {
  keys: PushSubscriptionKeys;
  privateKey: CryptoKey;
  publicKey: Bytes;
  auth: Bytes;
}

/** A browser's push subscription keys: a P-256 key pair and a 16-byte authentication secret. */
export async function subscriberKeys(): Promise<Subscriber> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { keys: { p256dh: b64(publicKey), auth: b64(auth) }, privateKey: pair.privateKey, publicKey, auth };
}

const b64 = (bytes: Bytes) => Buffer.from(bytes).toString("base64url");

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/** Decrypts an aes128gcm message (one record) as the subscriber's browser does. */
export async function decryptPushPayload(body: Bytes, subscriber: Subscriber): Promise<Bytes> {
  const salt = body.slice(0, 16);
  const keyIdLength = body[20]!;
  const senderPublic = body.slice(21, 21 + keyIdLength);
  const ciphertext = body.slice(21 + keyIdLength);
  const sender = await crypto.subtle.importKey("raw", senderPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: sender }, subscriber.privateKey, 256));
  const keyInfo = new Uint8Array([...new TextEncoder().encode("WebPush: info\0"), ...subscriber.publicKey, ...senderPublic]);
  const ikm = await hkdf(subscriber.auth, ecdh, keyInfo, 32);
  const cek = await hkdf(salt, ikm, new TextEncoder().encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  const end = padded.lastIndexOf(2);
  return padded.slice(0, end);
}
