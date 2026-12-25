import type { ApiErrorCode, Session } from "@/server/src/protocol";
import { API_URL } from "./config";
import { randomName } from "../server/src/names";
import { exportKey, generateKey } from "./crypto";
import { OPEN_ROOM, roomPath } from "./room-link";
import { saveSession } from "./session";

const TIMEOUT_MS = 10_000;

const ERROR_TEXT: Partial<Record<ApiErrorCode | "offline", string>> = {
  offline: "Can't reach Vault. Check your connection and try again.",
  gone: "This room no longer exists.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  room_full: "This room is full.",
  unavailable: "Vault is temporarily unavailable. Try again shortly.",
};

export class ApiFailure extends Error {
  constructor(readonly code: ApiErrorCode | "offline") {
    super(ERROR_TEXT[code] ?? "Something went wrong. Try again.");
  }
}

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

async function post(apiUrl: string, path: string, token?: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/rooms${path}`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "omit",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ApiFailure("offline");
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as { error?: ApiErrorCode } | null;
  throw new ApiFailure(body?.error ?? "unavailable");
}

/** In private rooms the browser picks the name, and the server never sees it. */
const withName = (session: Session): Session => ({ ...session, name: randomName() });

export const joinRoom = async (apiUrl: string, roomId: string) =>
  withName((await (await post(apiUrl, `/${roomId}/join`)).json()) as Session);

/** Takes a seat in a random open room, and returns the path to open. */
export async function joinOpenRoom(): Promise<string> {
  const session = (await (await post(API_URL, "/random/join")).json()) as Session;
  saveSession(session);
  return roomPath(session.roomId, OPEN_ROOM);
}

export const destroyRoom = async (apiUrl: string, roomId: string, token: string) => {
  await post(apiUrl, `/${roomId}/destroy`, token);
};

/** Creates a room and its key, and returns the path to open. */
export async function createRoom(): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("Vault needs a secure (HTTPS) connection to encrypt messages.");
  // The key is made first: if that fails, no room is left behind.
  const key = await exportKey(await generateKey());
  const session = withName((await (await post(API_URL, "")).json()) as Session);
  saveSession(session);
  return roomPath(session.roomId, key);
}
