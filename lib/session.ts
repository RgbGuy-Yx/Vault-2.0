import type { Session } from "@/server/src/protocol";

// Kept per tab, so a refresh returns as the same participant.
const storageKey = (roomId: string) => `vault:room:${roomId}`;

export function saveSession(session: Session): void {
  try {
    sessionStorage.setItem(storageKey(session.roomId), JSON.stringify(session));
  } catch {
    // Storage is blocked. The chat still works until the page is refreshed.
  }
}

export function loadSession(roomId: string): Session | null {
  try {
    const saved = sessionStorage.getItem(storageKey(roomId));
    return saved ? (JSON.parse(saved) as Session) : null;
  } catch {
    return null;
  }
}

export function clearSession(roomId: string): void {
  try {
    sessionStorage.removeItem(storageKey(roomId));
  } catch {
    // Nothing was stored.
  }
}
