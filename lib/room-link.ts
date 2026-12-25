const ROOM_PATH = /^\/room\/([A-Za-z0-9_-]{8})\/?$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** Stands where the key would be in the URL of an open room. */
export const OPEN_ROOM = "open";

export const roomPath = (roomId: string, key: string) => `/room/${roomId}#${key}`;

/** Returns the in-app path for a complete room link, or null. */
export function parseRoomLink(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim(), "https://vault.invalid");
  } catch {
    return null;
  }
  const roomId = ROOM_PATH.exec(url.pathname)?.[1];
  const key = url.hash.slice(1);
  return roomId && KEY.test(key) ? roomPath(roomId, key) : null;
}
