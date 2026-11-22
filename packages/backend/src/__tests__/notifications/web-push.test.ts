import { describe, expect, test } from "bun:test";
import { encryptPushPayload, generateVapidKeys, importEcdhKeyPair, sendWebPush, vapidAuthorization } from "../../notifications/web-push.js";
import { decryptPushPayload, startFakePushService, subscriberKeys } from "../helpers/fake-push-service.js";

const b64 = (value: string) => new Uint8Array(Buffer.from(value.replace(/\s+/g, ""), "base64url"));

// RFC 8291, Section 5 and Appendix A.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  result: `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
           mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
           pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`,
};

describe("encryptPushPayload (RFC 8291, aes128gcm)", () => {
  test("gives RFC 8291's example message for its keys and salt", async () => {
    const sender = await importEcdhKeyPair(RFC.asPublic, RFC.asPrivate);
    const body = await encryptPushPayload(new TextEncoder().encode(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: b64(RFC.salt), sender });
    expect(Buffer.from(body).toString("base64url")).toBe(RFC.result.replace(/\s+/g, ""));
  });

  test("with a fresh key and salt each time, which the subscriber decrypts", async () => {
    const subscriber = await subscriberKeys();
    const plaintext = new TextEncoder().encode(JSON.stringify({ title: "Done" }));
    const first = await encryptPushPayload(plaintext, subscriber.keys);
    const second = await encryptPushPayload(plaintext, subscriber.keys);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
    expect(new TextDecoder().decode(await decryptPushPayload(first, subscriber))).toBe(JSON.stringify({ title: "Done" }));
  });
});

describe("vapidAuthorization (RFC 8292)", () => {
  test("signs a JWT for the push service's origin, valid for 12 hours, with the subject, and gives the public key", async () => {
    const keys = await generateVapidKeys();
    const now = 1_700_000_000_000;
    const header = await vapidAuthorization("https://web.push.apple.com/QGu3Yk/abc?x=1", keys, "mailto:me@example.com", now);

    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, jwt, k] = match!;
    expect(k).toBe(keys.publicKey);
    const [head, claims, signature] = jwt!.split(".");
    expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ aud: "https://web.push.apple.com", exp: now / 1000 + 12 * 3600, sub: "mailto:me@example.com" });

    const publicKey = await crypto.subtle.importKey("raw", b64(keys.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, b64(signature!), new TextEncoder().encode(`${head}.${claims}`));
    expect(valid).toBe(true);
  });

  test("a key pair is a P-256 public key (65 bytes, uncompressed) and a private JWK", async () => {
    const keys = await generateVapidKeys();
    expect(b64(keys.publicKey)).toHaveLength(65);
    expect(b64(keys.publicKey)[0]).toBe(4);
    expect(keys.privateKey).toMatchObject({ kty: "EC", crv: "P-256" });
  });
});

describe("sendWebPush", () => {
  test("posts the encrypted message with its headers, and gives the push service's status", async () => {
    const service = startFakePushService();
    try {
      const subscriber = await subscriberKeys();
      const vapid = await generateVapidKeys();
      const status = await sendWebPush(
        { endpoint: service.endpoint("one"), keys: subscriber.keys },
        { title: "Hello" },
        { vapid, subject: "mailto:me@example.com", topic: "session:abc", ttlSeconds: 600 },
      );
      expect(status).toBe(201);
      const [request] = service.requests;
      expect(request!.headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "600", urgency: "normal" });
      expect(request!.headers.authorization).toStartWith("vapid t=");
      expect(request!.headers.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
      expect(JSON.parse(new TextDecoder().decode(await decryptPushPayload(request!.body, subscriber)))).toEqual({ title: "Hello" });
    } finally {
      service.stop();
    }
  });
});
