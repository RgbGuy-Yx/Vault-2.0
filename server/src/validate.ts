import type { ClientFrame } from "./protocol.js";

const ROOM_ID = /^[A-Za-z0-9_-]{8}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * base64url of a 12-byte IV, the ciphertext and a 16-byte tag. The longest body
 * is an 11-character name, a newline and 4,000 characters at 3 UTF-8 bytes each:
 * 12,040 bytes, or 16,054 characters.
 */
const BODY = /^[A-Za-z0-9_-]{39,16054}$/;

export const MAX_FRAME_BYTES = 17 * 1024;

export const isRoomId = (value: unknown): value is string => typeof value === "string" && ROOM_ID.test(value);
export const isToken = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value);

export function parseFrame(raw: string): ClientFrame | null {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof frame !== "object" || frame === null) return null;

  const { type, roomId, token, cid, body } = frame as Record<string, unknown>;
  if (type === "auth" && isRoomId(roomId) && isToken(token)) return { type, roomId, token };
  if (type === "send" && typeof cid === "string" && UUID.test(cid) && typeof body === "string" && BODY.test(body)) {
    return { type, cid, body };
  }
  return null;
}
