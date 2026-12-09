/**
 * WebSocket Handlers
 *
 * The browser socket carries the server's broadcasts (session events, session and node updates); the
 * process owner (`server-process.ts`) registers and unregisters the sockets (they outlive an app) and hands
 * each browser message to the running app. The browser sends the heartbeat's `ping` and its `presence`
 * (notifications' in-use rule, docs/dev/notifications.md): session operations (prompt, steer, abort) are
 * HTTP routes (`routes/sessions.ts`).
 */

import { PRESENCE_LEVELS, type BrowserPresence, type PresenceLevel, type WebSocketLike, type WsClient } from "./state.js";

function sendToWs(ws: WebSocketLike, data: unknown): void {
  try {
    ws.send(JSON.stringify(data));
  } catch {
    // ignore send errors on closed sockets
  }
}

const optionalString = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;

const isPresenceLevel = (value: unknown): value is PresenceLevel => PRESENCE_LEVELS.some(level => level === value);

function parsePresence(cmd: Record<string, unknown>): BrowserPresence | null {
  const deviceId = optionalString(cmd.deviceId);
  const { url, idleMs } = cmd;
  if (deviceId === undefined || !isPresenceLevel(cmd.level)) return null;
  if (typeof url !== "string" || url.length > 500 || (url !== "/" && !url.startsWith("/#/"))) return null;
  if (typeof idleMs !== "number" || !Number.isFinite(idleMs) || idleMs < 0) return null;
  // The page's clock may differ from the server's: its idle time, not its time, is sent.
  const now = Date.now();
  return { deviceId, level: cmd.level, url, lastInputAt: now - idleMs, reportedAt: now };
}

/** A message from browser socket `ws`, which the process registered among `browsers`. */
export function handleWsMessage(browsers: ReadonlySet<WsClient>, ws: WebSocketLike, message: string | Buffer, presenceChanged?: () => void): void {
  const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(raw);
  } catch {
    sendToWs(ws, { type: "error", error: "Invalid JSON" });
    return;
  }
  if (cmd.type === "ping") {
    sendToWs(ws, { type: "pong" });
  } else if (cmd.type === "presence") {
    const presence = parsePresence(cmd) ?? undefined;
    for (const browser of browsers) if (browser.ws === ws) browser.presence = presence;
    if (!presence) sendToWs(ws, { type: "error", error: "Invalid presence" });
    presenceChanged?.();
  } else {
    sendToWs(ws, { type: "error", error: `Unknown command: ${String(cmd.type)}` });
  }
}
