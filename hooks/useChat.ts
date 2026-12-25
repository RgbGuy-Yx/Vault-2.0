"use client";

import { useEffect, useState } from "react";
import { ChatClient, type ChatState } from "@/lib/chat-client";
import { API_URL, WS_URL } from "@/lib/config";
import { clearSession, loadSession, saveSession } from "@/lib/session";

/** Connects while mounted. In private rooms, waits until the key is available. */
export function useChat(roomId: string, key: CryptoKey | null, open: boolean) {
  const [chat, setChat] = useState<{ client: ChatClient; state: ChatState } | null>(null);

  useEffect(() => {
    if (!key && !open) return;
    const client = new ChatClient({
      apiUrl: API_URL,
      wsUrl: WS_URL,
      roomId,
      key,
      sessions: { load: loadSession, save: saveSession, clear: clearSession },
    });
    const unsubscribe = client.subscribe(() => setChat({ client, state: client.getState() }));
    const retry = () => client.retryNow();
    window.addEventListener("online", retry);
    // Deferred so React's development double-mount doesn't join twice.
    const startTimer = setTimeout(() => client.start(), 0);

    return () => {
      clearTimeout(startTimer);
      window.removeEventListener("online", retry);
      unsubscribe();
      client.stop();
    };
  }, [roomId, key, open]);

  return chat;
}

/** Milliseconds until `deadline`, updated twice a second. */
export function useRemaining(deadline: number | null): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (deadline === null) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [deadline]);

  return deadline === null ? 0 : Math.max(0, deadline - now);
}
