"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useParams, useRouter } from "next/navigation";
import { MessageList } from "@/components/MessageList";
import { useChat, useRemaining } from "@/hooks/useChat";
import { createRoom, errorText } from "@/lib/api";
import type { ChatMessage, ChatState } from "@/lib/chat-client";
import { importKey } from "@/lib/crypto";
import { OPEN_ROOM, roomPath } from "@/lib/room-link";
import type { CloseReason } from "@/server/src/protocol";

const ROOM_LIFETIME_MS = 10 * 60 * 1000;
const POPUP_MS = 5_000;
const NO_MESSAGES: ChatMessage[] = [];

function formatClock(ms: number) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function warningFor(remainingMs: number) {
  const startedWithin = (threshold: number) => remainingMs <= threshold && remainingMs > threshold - POPUP_MS;
  if (startedWithin(2 * 60 * 1000)) return "This room closes in 2 minutes.";
  if (startedWithin(30 * 1000)) return "This room closes in 30 seconds.";
  return null;
}

const STATUS_TEXT: Record<ChatState["phase"], string> = {
  connecting: "Connecting...",
  online: "Connected",
  reconnecting: "Reconnecting...",
  closed: "Room closed",
};

/** The room key, from the part of the URL the browser never sends to a server. */
function useRoomKey() {
  const hash = useSyncExternalStore(
    (onChange) => {
      window.addEventListener("hashchange", onChange);
      return () => window.removeEventListener("hashchange", onChange);
    },
    () => window.location.hash.slice(1),
    () => null,
  );
  const [imported, setImported] = useState<{ hash: string; key: CryptoKey | null } | null>(null);

  useEffect(() => {
    if (hash === null || hash === OPEN_ROOM) return;
    let current = true;
    const finish = (key: CryptoKey | null) => {
      if (current) setImported({ hash, key });
    };
    importKey(hash).then(finish, () => finish(null));
    return () => {
      current = false;
    };
  }, [hash]);

  const ready = imported !== null && imported.hash === hash;
  return { hash, open: hash === OPEN_ROOM, key: ready ? imported.key : null, missing: ready && imported.key === null };
}

export default function RoomPage() {
  const params = useParams();
  const router = useRouter();
  const roomId = String(params.id ?? "");
  const { hash, open, key, missing: keyMissing } = useRoomKey();

  const chat = useChat(roomId, key, open);
  const client = chat?.client;
  const state = chat?.state;
  const phase = state?.phase ?? "connecting";
  const [muted, setMuted] = useState<string[]>([]);
  const allMessages = state?.messages ?? NO_MESSAGES;
  const messages = useMemo(() => allMessages.filter((m) => !muted.includes(m.from)), [allMessages, muted]);
  const people = state?.people ?? [];
  const others = people.filter(({ id }) => id !== state?.me);
  const votesNeeded = Math.floor(people.length / 2) + 1;
  const tally = (target: string) => `${state?.votes[target] ?? 0}/${votesNeeded}`;
  const destroyLabel = open ? `Vote to destroy ${tally("room")}` : "Destroy_Session";
  const online = phase === "online";
  const remainingMs = useRemaining(state?.expiresAt ?? null);
  const timeKnown = state?.expiresAt != null;
  const clock = timeKnown ? formatClock(remainingMs) : "--:--";
  const warning = timeKnown ? warningFor(remainingMs) : null;
  const statusText = keyMissing ? "Key required" : STATUS_TEXT[phase];

  const [draft, setDraft] = useState("");
  const [confirmingDestroy, setConfirmingDestroy] = useState(false);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [seenCount, setSeenCount] = useState(0);
  const [showPayload, setShowPayload] = useState(false);
  const [didCopy, setDidCopy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const dangerLevel = !timeKnown || remainingMs > 2 * 60 * 1000
    ? "normal"
    : remainingMs <= 30 * 1000 ? "critical" : "warning";
  const progress = Math.min(100, (remainingMs / ROOM_LIFETIME_MS) * 100);
  const hasUnread = !stickToBottom && messages.length > seenCount;

  const copyLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin + roomPath(roomId, hash ?? ""));
      setDidCopy(true);
      window.setTimeout(() => setDidCopy(false), 1500);
    } catch {
      setDidCopy(false);
    }
  }, [roomId, hash]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    node?.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (stickToBottom) scrollToBottom();
  }, [messages.length, stickToBottom, scrollToBottom]);

  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    setStickToBottom(nearBottom);
    setSeenCount(messages.length);
  };

  const handleSendMessage = (e: FormEvent) => {
    e.preventDefault();
    if (client?.send(draft)) {
      setDraft("");
      setStickToBottom(true);
    }
  };

  const handleRetry = useCallback((messageKey: string) => client?.resend(messageKey), [client]);

  const handleDestroyRoom = () => {
    setConfirmingDestroy(false);
    if (open) client?.vote("room");
    else void client?.destroy();
  };

  const createNewRoom = async () => {
    setCreateError(null);
    try {
      router.push(await createRoom());
    } catch (error) {
      setCreateError(errorText(error));
    }
  };

  return (
    <main className="h-[100dvh] w-full overflow-hidden bg-black text-white">
      <div className="flex h-full flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between border-b border-[#3b1111] bg-black px-4 md:px-6">
          <div className="flex h-full items-center gap-8">
            <p
              className="font-display text-xl font-bold uppercase text-[#ff3434] drop-shadow-[0_0_12px_rgba(255,52,52,0.55)]"
            >
              Vault
            </p>
            <div className="hidden h-full items-center gap-7 font-mono text-xs uppercase tracking-[0.22em] text-zinc-600 md:flex">
              <span className="flex h-full items-center border-b-2 border-[#ff3434] text-[#ff3434]">
                Terminal
              </span>
            </div>
          </div>
          <div className="flex items-center gap-3 font-mono text-xs uppercase tracking-[0.18em] text-[#ff3434]">
            <span className="hidden md:inline">{open ? "Open_Room" : "Private_Link"}</span>
            <button
              onClick={() => router.push("/")}
              className="border border-[#3b1111] px-3 py-2 hover:border-[#ff3434]"
            >
              Exit
            </button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[220px_minmax(0,1fr)_300px]">
          <aside className="hidden border-r border-[#3b1111] bg-[#050505] lg:flex lg:flex-col">
            <div className="border-b border-[#3b1111] p-6">
              <p
                className="font-display text-xl font-bold uppercase text-[#ff3434]"
              >
                Anonymous
              </p>
              <p className="mt-2 font-mono text-[10px] uppercase tracking-[0.18em] text-zinc-600">
                No_Login_Session
              </p>
            </div>
            <div className="space-y-2 p-4 font-mono text-xs uppercase tracking-[0.14em] text-zinc-600">
              <div className="border-l-4 border-[#ff3434] bg-[#2a0909] px-4 py-4 text-[#ff3434]">
                Terminal
              </div>
            </div>
            <div className="mt-auto p-4">
              <div className="border border-[#3b1111] p-4 font-mono text-[10px] uppercase leading-5 tracking-[0.12em] text-zinc-600">
                Room closes automatically. Destroying it removes it for everyone immediately.
              </div>
            </div>
          </aside>

          <section className="flex min-h-0 flex-col border-r border-[#3b1111] bg-[#030303]">
            <div className="flex shrink-0 flex-col border-b border-[#3b1111] bg-[#090606] md:flex-row md:items-center md:justify-between">
              <div className="flex min-w-0 items-center gap-4 px-4 py-3 font-mono text-xs uppercase tracking-[0.18em] md:px-6">
                <span className="truncate text-zinc-600">
                  {`Room_${roomId}`}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 px-4 pb-3 md:px-6 md:pb-0">
                {open && <strong className="font-mono text-[10px] text-amber-300">Not end-to-end encrypted</strong>}
                <label className={`${open ? "hidden" : "flex"} items-center gap-2 font-mono text-[10px] text-zinc-400`}>
                  <input
                    type="checkbox"
                    checked={showPayload}
                    onChange={(e) => setShowPayload(e.target.checked)}
                    className="accent-[#ff3434]"
                  />
                  What the server sees
                </label>
                <span className="border border-[#3b1111] px-2 py-1 font-mono text-[10px] uppercase tracking-[0.14em] text-zinc-500">
                  {statusText}
                </span>
                <button
                  onClick={copyLink}
                  disabled={!key}
                  className="lg:hidden disabled:hidden border border-[#3b1111] px-2 py-1 font-mono text-[10px] uppercase tracking-[0.14em] text-[#ff3434] active:bg-[#ff3434] active:text-black"
                >
                  {didCopy ? "Copied" : "Copy link"}
                </button>
              </div>
            </div>

            <div className="grid shrink-0 gap-3 border-b border-[#3b1111] bg-black/40 p-4 md:hidden">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-zinc-600">
                  Expires_In
                </span>
                <span className={`font-display text-3xl text-[#ff3434] ${dangerLevel === "critical" ? "animate-pulse font-bold" : ""}`}>
                  {clock}
                </span>
              </div>
              <div className="h-1 bg-[#221010]">
                <div className={`h-full ${dangerLevel === "warning" ? "bg-amber-300" : "bg-[#ff3434]"}`} style={{ width: `${progress}%` }} />
              </div>
              <button
                onClick={() => setConfirmingDestroy(true)}
                disabled={!state?.name || phase === "closed"}
                className="h-11 border border-[#ff3434] font-mono text-xs font-bold uppercase tracking-[0.18em] text-[#ff3434] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {destroyLabel}
              </button>
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col">
              <div className="pointer-events-none absolute inset-0 opacity-45 bg-[linear-gradient(rgba(255,52,52,0.08)_1px,transparent_1px),linear-gradient(90deg,rgba(255,52,52,0.08)_1px,transparent_1px)] bg-size-[24px_24px]" />
              <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_0%,rgba(0,0,0,0.9)_78%)]" />

              <div className="relative z-10 flex min-h-0 flex-1 flex-col">
                {keyMissing ? (
                  <div className="flex flex-1 items-center justify-center p-6 text-center animate-in">
                    <div className="max-w-md">
                      <p className="text-[10px] uppercase tracking-[0.2em] text-[#ff5248]">Encryption key required</p>
                      <h2 className="mt-3 font-display text-3xl uppercase">
                        Missing room key
                      </h2>
                      <p className="mt-4 text-sm leading-6 text-zinc-400">
                        This room is encrypted, and the link you opened has no valid key after the #. Ask for the complete link.
                      </p>
                      <button
                        onClick={() => router.push("/")}
                        className="mt-7 h-12 bg-[#ff5248] px-7 text-[11px] font-semibold uppercase tracking-[0.14em] text-black hover:bg-red-500 transition-colors"
                      >
                        Return Home
                      </button>
                    </div>
                  </div>
                ) : phase === "closed" ? (
                  <FinalState
                    reason={state?.closedReason ?? "gone"}
                    error={createError}
                    onCreateNewRoom={createNewRoom}
                    onGoHome={() => router.push("/")}
                  />
                ) : (
                  <>
                    {people.length > 0 && (
                      <section aria-label="People" className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-[#3b1111] bg-black px-4 py-2 font-mono text-xs text-zinc-400 md:px-6">
                        <p role="status">
                          {others.length === 0 ? "1 person. Waiting for someone to join..." : `${people.length} people`}
                        </p>
                        {open && others.map(({ id, name }) => (
                          <div key={id} className="flex items-center gap-2">
                            <span className="text-[#ff3434]">{name}</span>
                            <button
                              aria-label={`Mute ${name}`}
                              aria-pressed={muted.includes(id)}
                              onClick={() => setMuted(muted.includes(id) ? muted.filter((m) => m !== id) : [...muted, id])}
                              className="border border-[#3b1111] px-2 py-1"
                            >
                              {muted.includes(id) ? "Muted" : "Mute"}
                            </button>
                            {/* You can't vote on yourself, so two people can never reach a majority. */}
                            {people.length > 2 && (
                              <button
                                aria-label={`Vote to kick ${name}, ${tally(id)} votes`}
                                disabled={!online}
                                onClick={() => client?.vote(id)}
                                className="border border-[#3b1111] px-2 py-1 disabled:opacity-40"
                              >
                                Kick {tally(id)}
                              </button>
                            )}
                          </div>
                        ))}
                      </section>
                    )}
                    <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-12 md:px-8">
                      {messages.length === 0 ? (
                        <div className="flex min-h-full items-center justify-center text-center animate-in">
                          <div className="max-w-md border border-[#3b1111] bg-black/70 p-8">
                            <p className="font-mono text-[10px] uppercase tracking-[0.28em] text-[#ff3434]">
                              Awaiting_Input
                            </p>
                            <p
                              className="mt-3 font-display text-3xl uppercase text-zinc-100"
                            >
                              No messages yet.
                            </p>
                            <p className="mt-4 text-sm leading-6 text-zinc-500">
                              Use Copy link to invite someone. Messages disappear when the timer ends.
                            </p>
                          </div>
                        </div>
                      ) : (
                        <MessageList messages={messages} canRetry={online} showPayload={showPayload} onRetry={handleRetry} />
                      )}
                    </div>

                    {hasUnread && (
                      <button
                        onClick={scrollToBottom}
                        className="mx-auto mb-3 border border-[#ff3434] bg-[#ff3434] px-4 py-2 font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-black animate-bounce shadow-[0_0_15px_rgba(255,52,52,0.4)]"
                      >
                        New_Messages
                      </button>
                    )}

                    {(state?.notice || phase === "reconnecting") && (
                      <div role="status" className="border-t border-[#3b1111] bg-[#2a0909] px-4 py-2 font-mono text-xs text-[#ff5248]">
                        {state?.notice ?? "Connection lost. Reconnecting. Your messages are still here."}
                      </div>
                    )}

                    <form onSubmit={handleSendMessage} className="shrink-0 border-t border-[#3b1111] bg-black p-4 relative">
                      <div className="flex items-end gap-2">
                        <textarea
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              e.currentTarget.form?.requestSubmit();
                            }
                          }}
                          aria-label="Message"
                          rows={1}
                          maxLength={4000}
                          placeholder={
                            online ? "Type a message..." : "You can type now and send once connected..."
                          }
                          className="max-h-28 min-h-16 min-w-0 flex-1 resize-none border-l-4 border-[#ff3434] bg-[#0d0d0d] px-5 py-4 font-mono text-sm leading-6 text-zinc-100 placeholder:text-[#7a2323] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={!online || draft.trim().length === 0}
                          className="h-16 bg-[#e92727] px-6 font-mono text-xs font-bold uppercase tracking-[0.22em] text-black shadow-[0_0_22px_rgba(233,39,39,0.28)] disabled:cursor-not-allowed disabled:opacity-40 hover:bg-[#ff3434] transition-colors"
                        >
                          Send
                        </button>
                      </div>
                      <div className="mt-3 flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.14em] text-zinc-700">
                        <span>No_Login // No_Permanent_History</span>
                        <span>{draft.length}/4000</span>
                      </div>
                    </form>
                  </>
                )}
              </div>
            </div>
          </section>

          <aside className="hidden overflow-y-auto bg-[#0b0b0b] lg:flex lg:flex-col">
            <div className="space-y-7 p-6">
              <section>
                <p className="border-b border-[#3b1111] pb-3 font-mono text-xs uppercase tracking-[0.22em] text-[#ff3434]">
                  Session_Metadata
                </p>
                <div className="mt-5 space-y-5">
                  <div>
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-700">
                      Room_ID
                    </p>
                    <p
                      className="mt-1 font-display text-xl text-zinc-100"
                    >
                      {roomId}
                    </p>
                    <button
                      onClick={copyLink}
                      disabled={!key}
                      className="mt-3 inline-flex disabled:hidden h-10 items-center justify-center border border-[#3b1111] px-4 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#ff3434] transition-colors hover:border-[#ff3434] hover:bg-[#ff3434]/10 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {didCopy ? "Copied" : "Copy link"}
                    </button>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-700">
                      Session_Time_Remaining
                    </p>
                    <p
                      className={`mt-1 font-display text-5xl text-[#ff3434] ${dangerLevel === "critical" ? "animate-pulse font-bold" : ""}`}
                    >
                      {clock}
                    </p>
                    <div className="mt-4 h-1 bg-[#221010]">
                      <div
                        className={`h-full transition-all duration-300 ${dangerLevel === "warning" ? "bg-amber-300" : "bg-[#ff3434]"
                          }`}
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-zinc-700">
                      Privacy_Level
                    </p>
                    <p className="mt-2 border border-[#3b1111] px-3 py-2 font-mono text-xs uppercase tracking-[0.14em] text-[#ff3434]">
                      Anonymous // Ephemeral
                    </p>
                  </div>
                </div>
              </section>

              <section>
                <p className="border-b border-[#3b1111] pb-3 font-mono text-xs uppercase tracking-[0.22em] text-[#ff3434]">
                  Active_Identity
                </p>
                <div className="mt-5 border border-[#3b1111] bg-[#170b0b] px-4 py-3 font-mono text-sm uppercase tracking-[0.12em] text-zinc-200">
                  <span className={`mr-2 inline-block h-2 w-2 shadow-[0_0_10px_rgba(255,52,52,0.8)] ${online ? "bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.8)]" : "bg-[#ff3434]"}`} />
                  {state?.name ?? "..."}
                </div>
              </section>
            </div>

            <div className="mt-auto space-y-5 p-6">
              <div className="border border-[#3b1111] p-4 font-mono text-[10px] uppercase leading-5 tracking-[0.12em] text-[#d76c6c]">
                Warning: Destroying this room deletes the current session immediately.
              </div>
              <button
                onClick={() => setConfirmingDestroy(true)}
                disabled={!state?.name || phase === "closed"}
                className="h-16 w-full border-2 border-[#ff3434] font-display text-lg font-bold uppercase tracking-[0.2em] text-[#ff3434] shadow-[0_0_28px_rgba(255,52,52,0.18)] hover:bg-[#ff3434] hover:text-black disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
              >
                {destroyLabel}
              </button>
            </div>
          </aside>
        </div>
      </div>

      {warning && (
        <div className="fixed top-20 left-1/2 -translate-x-1/2 z-50 w-[90%] max-w-md border border-[#ff3434] bg-[#090909] p-4 shadow-[0_0_20px_rgba(255,52,52,0.4)] animate-slide-up">
          <div className="flex items-center gap-3">
            <span className="flex h-2 w-2 shrink-0 animate-pulse bg-[#ff3434]"></span>
            <p className="font-mono text-xs uppercase tracking-[0.14em] text-[#ff3434]">
              {warning}
            </p>
          </div>
        </div>
      )}

      {confirmingDestroy && phase !== "closed" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4 animate-fade-in">
          <div className="w-full max-w-md border border-[#ff3434] bg-[#090909] p-6 shadow-[0_0_50px_rgba(255,52,52,0.2)] animate-in">
            <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#ff3434]">
              Destructive_Command
            </p>
            <h2 className="mt-3 font-display text-3xl uppercase">
              {open ? "Vote to destroy this room?" : "Destroy this room?"}
            </h2>
            <p className="mt-4 text-sm leading-6 text-zinc-400">
              {open && `It takes ${votesNeeded} of ${people.length} people to agree. `}
              The room closes for everyone and its data is deleted. This cannot be undone.
            </p>
            <div className="mt-6 flex justify-end gap-3">
              <button
                onClick={() => setConfirmingDestroy(false)}
                className="h-11 border border-[#3b1111] px-5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-zinc-300 hover:border-zinc-200 transition-colors"
              >
                Keep Chat
              </button>
              <button
                onClick={handleDestroyRoom}
                className="h-11 bg-[#ff3434] px-5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-black hover:bg-red-500 transition-colors"
              >
                {open ? "Vote" : "Destroy Room"}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

function FinalState({
  reason,
  error,
  onCreateNewRoom,
  onGoHome,
}: {
  reason: CloseReason;
  error: string | null;
  onCreateNewRoom: () => void;
  onGoHome: () => void;
}) {
  const copy = {
    expired: {
      eyebrow: "Room expired",
      title: "This room has expired.",
      body: "The 10-minute timer ended, so the room was deleted.",
      action: "Create New Room",
      onAction: onCreateNewRoom,
    },
    destroyed: {
      eyebrow: "Room destroyed",
      title: "This room was destroyed.",
      body: "The room was deleted for everyone.",
      action: "Create New Room",
      onAction: onCreateNewRoom,
    },
    full: {
      eyebrow: "Room locked",
      title: "This room is full.",
      body: "Private rooms lock when the second person joins.",
      action: "Create New Room",
      onAction: onCreateNewRoom,
    },
    kicked: {
      eyebrow: "Removed",
      title: "You were voted out.",
      body: "Most people in the room voted to remove you.",
      action: "Return Home",
      onAction: onGoHome,
    },
    gone: {
      eyebrow: "Room not found",
      title: "This room is gone.",
      body: "It may have expired, been destroyed or never existed. Open rooms also give up your seat if you are away too long.",
      action: "Return Home",
      onAction: onGoHome,
    },
  }[reason];

  return (
    <div className="flex flex-1 items-center justify-center p-6 text-center animate-in">
      <div className="max-w-md">
        <p className="text-[10px] uppercase tracking-[0.2em] text-[#ff5248]">{copy.eyebrow}</p>
        <h2 className="mt-3 font-display text-4xl uppercase">
          {copy.title}
        </h2>
        <p className="mt-4 text-sm leading-6 text-zinc-400">{copy.body}</p>
        <button
          onClick={copy.onAction}
          className="mt-7 h-12 bg-[#ff5248] px-7 text-[11px] font-semibold uppercase tracking-[0.14em] text-black hover:bg-red-500 transition-colors"
        >
          {copy.action}
        </button>
        {error && <p role="alert" className="mt-4 text-sm text-rose-400">{error}</p>}
      </div>
    </div>
  );
}
