import { describe, test, expect } from "bun:test";
import { handleWsMessage } from "../ws.js";
import type { WsClient } from "../state.js";

/** A socket that keeps what is sent to it, registered as a browser. */
function createMockWs() {
  const sent: string[] = [];
  const ws = { send(data: string) { sent.push(data); return data.length; } };
  const client: WsClient = { ws };
  return {
    ws,
    client,
    browsers: new Set([client]),
    messages: () => sent.map((data) => JSON.parse(data)),
  };
}

describe("handleWsMessage", () => {
  test("answers a ping with a pong", () => {
    const socket = createMockWs();
    handleWsMessage(socket.browsers, socket.ws, JSON.stringify({ type: "ping" }));
    expect(socket.messages()).toEqual([{ type: "pong" }]);
  });

  test("answers a message that is not JSON, as a string or a buffer, with an error", () => {
    const socket = createMockWs();
    handleWsMessage(socket.browsers, socket.ws, "not valid json{{{");
    handleWsMessage(socket.browsers, socket.ws, Buffer.from("not json"));
    expect(socket.messages()).toEqual([{ type: "error", error: "Invalid JSON" }, { type: "error", error: "Invalid JSON" }]);
  });

  test("answers any other command, session operations included (they are HTTP routes), with an error", () => {
    const socket = createMockWs();
    handleWsMessage(socket.browsers, socket.ws, JSON.stringify({ type: "prompt", sessionId: "s", clientId: "c", message: [{ type: "text", text: "hi" }] }));
    expect(socket.messages()).toEqual([{ type: "error", error: "Unknown command: prompt" }]);
  });

  test("keeps the page's presence on its browser, with when it arrived, each message replacing the last; a malformed one is refused and forgets it", () => {
    const socket = createMockWs();
    const before = Date.now();
    handleWsMessage(socket.browsers, socket.ws, JSON.stringify({ type: "presence", deviceId: "d1", level: "here", url: "/#/settings/nodes", idleMs: 60_000 }));
    expect(socket.client.presence).toEqual({ deviceId: "d1", level: "here", url: "/#/settings/nodes", lastInputAt: expect.any(Number), reportedAt: expect.any(Number) });
    const { lastInputAt, reportedAt } = socket.client.presence!;
    expect(reportedAt).toBeGreaterThanOrEqual(before);
    expect(reportedAt).toBeLessThanOrEqual(Date.now());
    expect(lastInputAt).toBe(reportedAt - 60_000);
    handleWsMessage(socket.browsers, socket.ws, JSON.stringify({ type: "presence", deviceId: null, level: "away", url: "/", idleMs: 0 }));
    expect(socket.client.presence).toMatchObject({ deviceId: null, level: "away", url: "/" });

    handleWsMessage(socket.browsers, socket.ws, JSON.stringify({ type: "presence", deviceId: 7, level: "busy" }));
    // What the page is now is unknown: what it said before no longer counts.
    expect(socket.client.presence).toBeUndefined();
    expect(socket.messages()).toEqual([{ type: "error", error: "Invalid presence" }]);
  });
});
