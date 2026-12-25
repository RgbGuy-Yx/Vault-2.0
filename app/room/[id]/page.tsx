"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useParams, useRouter } from "next/navigation";
import { MediaButtons } from "@/components/MediaButtons";
import { MessageList } from "@/components/MessageList";
import { useChat, useRemaining } from "@/hooks/useChat";
import { createRoom, errorText } from "@/lib/api";
import type { ChatMessage, ChatState } from "@/lib/chat-client";
import { importKey } from "@/lib/crypto";
import type { MediaBytes } from "@/lib/media";
import { OPEN_ROOM, roomPath } from "@/lib/room-link";
import type { CloseReason } from "@/server/src/protocol";

const ROOM_LIFETIME_MS = 10 * 60 * 1000;
const WARNING_MS = 5_000;
const MAX_LENGTH = 4000;
const NO_MESSAGES: ChatMessage[] = [];

function formatClock(ms: number) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function warningFor(remainingMs: number) {
  const startedWithin = (threshold: number) => remainingMs <= threshold && remainingMs > threshold - WARNING_MS;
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
  const votesFor = (target: string) => state?.votes[target] ?? 0;
  const online = phase === "online";
  const waiting = online && others.length === 0;
  const quiet = online && !allMessages.some(({ kind }) => kind === "chat");
  const ended = keyMissing ? "nokey" : phase === "closed" ? state?.closedReason ?? "gone" : null;
  const remainingMs = useRemaining(state?.expiresAt ?? null);
  const timeKnown = state?.expiresAt != null;
  const timeLeft = timeKnown ? `${Math.min(100, (remainingMs / ROOM_LIFETIME_MS) * 100)}%` : "100%";
  const urgent = timeKnown && remainingMs <= 2 * 60 * 1000;
  const presence = online ? (waiting ? "Only you" : `${people.length} people`) : STATUS_TEXT[phase];

  const [draft, setDraft] = useState("");
  const hasDraft = draft.trim().length > 0;
  const canSendMedia = state?.canSendMedia ?? false;
  const [stickToBottom, setStickToBottom] = useState(true);
  const [seenCount, setSeenCount] = useState(0);
  const [showPayload, setShowPayload] = useState(false);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const messageBox = useRef<HTMLTextAreaElement | null>(null);
  const destroyDialog = useRef<HTMLDialogElement | null>(null);

  const hasUnread = !stickToBottom && messages.length > seenCount;
  const kickTarget = others.find(({ id }) => votesFor(id) > 0);
  const notice =
    state?.notice ??
    (phase === "reconnecting" ? "Connection lost. Your messages are still here." : null) ??
    (timeKnown ? warningFor(remainingMs) : null) ??
    (votesFor("room") > 0 ? `${votesFor("room")} of ${votesNeeded} votes to destroy this room.` : null) ??
    (kickTarget ? `${votesFor(kickTarget.id)} of ${votesNeeded} votes to kick ${kickTarget.name}.` : null);

  const copyLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin + roomPath(roomId, hash ?? ""));
      setCopied("yes");
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied("failed");
    }
  }, [roomId, hash]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    node?.scrollTo({ top: node.scrollHeight });
  }, []);

  // Follows new messages, and keeps the newest in view when a phone keyboard shrinks the page.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !stickToBottom) return;
    const observer = new ResizeObserver(scrollToBottom);
    observer.observe(node);
    observer.observe(node.firstElementChild!);
    return () => observer.disconnect();
  }, [ended, stickToBottom, scrollToBottom]);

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
      messageBox.current?.focus();
    }
  };

  const handleSendMedia = (bytes: MediaBytes, seconds: number) => {
    if (client?.sendMedia(bytes, seconds)) setStickToBottom(true);
    messageBox.current?.focus();
  };

  const handleRetry = useCallback((messageKey: string) => client?.resend(messageKey), [client]);
  const handleReport = useCallback((messageKey: string) => client?.report(messageKey), [client]);

  const handleDestroyRoom = () => {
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

  const peopleList = (
    <>
      <p className="flex h-11 items-center justify-between gap-3 px-3">
        <span className="truncate">{state?.name}</span>
        <span className="text-quiet">You</span>
      </p>
      {others.map(({ id, name }) => (
        <div key={id} className="flex min-h-11 items-center pl-3">
          <span className={`min-w-0 flex-1 truncate ${muted.includes(id) ? "text-quiet line-through" : ""}`}>
            {name || allMessages.find((m) => m.from === id)?.sender || "Your guest"}
          </span>
          {open && (
            <button
              aria-label={`Mute ${name}`}
              aria-pressed={muted.includes(id)}
              onClick={() => setMuted(muted.includes(id) ? muted.filter((m) => m !== id) : [...muted, id])}
              className="h-11 px-3 text-quiet hover:text-ink"
            >
              {muted.includes(id) ? "Muted" : "Mute"}
            </button>
          )}
          {/* You can't vote on yourself, so two people can never reach a majority. */}
          {open && people.length > 2 && (
            <button
              aria-label={`Vote to kick ${name}, ${votesFor(id)} of ${votesNeeded} votes`}
              disabled={!online}
              onClick={() => client?.vote(id)}
              className="h-11 px-3 text-accent tabular-nums hover:text-white disabled:opacity-40"
            >
              Kick {votesFor(id)}/{votesNeeded}
            </button>
          )}
        </div>
      ))}
      {open && others.length > 0 && (
        <p className="px-3 pt-1 pb-2 text-[13px] text-quiet">
          Muting only affects what you see.{people.length > 2 && ` Kicking takes ${votesNeeded} votes.`}
        </p>
      )}
    </>
  );

  return (
    <main className="flex h-dvh flex-col overflow-hidden bg-ground text-ink scheme-dark">
      <header className="flex h-16 shrink-0 items-center gap-3 border-b border-white/8 px-4 text-sm sm:gap-6 sm:px-6">
        <p className="font-display text-lg font-bold text-accent">Vault</p>
        {!ended && (
          <>
            <div className="relative flex items-center gap-1.5 whitespace-nowrap">
              <p role="status" className={online ? "text-quiet" : "text-accent"}>{presence}</p>
              {open && others.length > 0 && online && (
                <>
                  <svg aria-hidden viewBox="0 0 10 6" className="w-2.5 fill-none stroke-quiet stroke-[1.5] lg:hidden"><path d="m1 1 4 4 4-4" /></svg>
                  <button popoverTarget="people" aria-label="Show people" className="absolute -inset-x-2 -inset-y-3 lg:hidden" />
                </>
              )}
            </div>
            <div className="ml-auto flex items-center gap-3 sm:gap-6">
              {timeKnown && (
                <p className={`font-display text-lg tabular-nums lg:hidden ${urgent ? "text-accent" : ""}`}>
                  <span className="sr-only">Time left </span>
                  <span>{formatClock(remainingMs)}</span>
                </p>
              )}
              <button onClick={() => router.push("/")} className="h-11 text-quiet hover:text-ink">Leave</button>
              <button
                onClick={() => destroyDialog.current?.showModal()}
                disabled={!state?.name}
                className="h-11 text-accent hover:text-white disabled:opacity-40 lg:hidden"
              >
                Destroy<span className="max-sm:sr-only"> room</span>
              </button>
            </div>
          </>
        )}
      </header>

      {ended ? (
        <FinalState reason={ended} error={createError} onCreateNewRoom={createNewRoom} onGoHome={() => router.push("/")} />
      ) : (
        <div className="flex min-h-0 flex-1">
          <section aria-label="Chat" className="relative isolate flex min-w-0 flex-1 flex-col bg-[#171312]">
            {/* The room drains as its time runs out. */}
            <div
              aria-hidden
              className="absolute inset-x-0 bottom-0 -z-10 border-t border-accent/50 bg-linear-to-b from-[#4a1913] to-[#1f0f0c] transition-[height] duration-1000 ease-linear"
              style={{ height: timeLeft }}
            />
            <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex min-h-full max-w-4xl flex-col justify-end px-4 py-6 sm:px-8 lg:text-lg">
                {quiet && !waiting && (
                  <section className="my-auto py-8">
                    <h1 className="font-display text-3xl font-medium text-balance sm:text-6xl sm:tracking-tight">
                      {open ? "Say hello" : "You\u2019re both here"}
                    </h1>
                    <p className="mt-4 max-w-md leading-7 text-pretty text-quiet">
                      {open
                        ? "Everyone here is a stranger with a random name. Nothing you write is kept."
                        : "The room is locked. Messages are encrypted in your browser before they\u2019re sent."}
                    </p>
                  </section>
                )}
                {waiting && (
                  <section className="my-auto py-8">
                    <h1 className="font-display text-3xl font-medium text-balance sm:text-6xl sm:tracking-tight">
                      {open ? "Waiting for someone to join" : "Invite one person"}
                    </h1>
                    <p className="mt-3 max-w-md leading-7 text-pretty text-quiet">
                      {open
                        ? "Keep this page open. Up to four other people can join, and their names will appear here."
                        : "Send them this link. The room locks as soon as they join, and everything disappears when the time runs out."}
                    </p>
                    {!open && (
                      <div className="mt-8 flex max-w-xl gap-2 max-sm:flex-col">
                        <input
                          readOnly
                          aria-label="Room link"
                          value={window.location.origin + roomPath(roomId, hash ?? "")}
                          onFocus={(e) => e.target.select()}
                          className="h-12 min-w-0 flex-1 rounded-sm border border-white/15 bg-ground px-4 text-base text-ellipsis focus:border-white/40 focus:outline-none max-sm:flex-none"
                        />
                        <button onClick={copyLink} className="h-12 min-w-36 rounded-sm bg-accent px-6 font-semibold text-black hover:bg-white">
                          {copied === "yes" ? "Link copied" : "Copy link"}
                        </button>
                      </div>
                    )}
                    {copied === "failed" && (
                      <p role="alert" className="mt-3 text-sm text-accent">Couldn&apos;t copy. Select the link and copy it yourself.</p>
                    )}
                  </section>
                )}
                {/* The opening text and the message box already give your name. */}
                {(!quiet || messages.length > 1) && <MessageList messages={messages} open={open} canRetry={online} showPayload={showPayload} onRetry={handleRetry} onReport={handleReport} />}
              </div>
            </div>

            <div className="relative mx-auto w-full max-w-4xl shrink-0 px-4 pb-4 sm:px-8">
              {hasUnread && (
                <button
                  onClick={scrollToBottom}
                  className="absolute -top-12 left-1/2 h-10 -translate-x-1/2 rounded-sm bg-ink px-4 text-sm font-semibold text-black"
                >
                  New messages
                </button>
              )}
              <p role="status" className="text-sm text-accent not-empty:pb-3">{notice}</p>
              <form
                onSubmit={handleSendMessage}
                className="flex items-end gap-2 rounded-sm border border-white/15 bg-raised p-1.5 focus-within:border-white/40"
              >
                <textarea
                  ref={messageBox}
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
                  maxLength={MAX_LENGTH}
                  placeholder={online ? `Message as ${state?.name}` : "Type now, send once connected"}
                  className="field-sizing-content max-h-36 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-3 py-2.5 leading-6 placeholder:text-quiet focus:outline-none"
                />
                {canSendMedia && <MediaButtons open={open} showMic={!hasDraft} disabled={!online} onSend={handleSendMedia} />}
                {(hasDraft || !canSendMedia) && (
                  <button
                    type="submit"
                    disabled={!online || !hasDraft}
                    className="h-11 rounded-sm bg-accent px-5 font-semibold text-black hover:bg-white disabled:bg-white/8 disabled:text-quiet"
                  >
                    Send
                  </button>
                )}
              </form>
              <div className="mt-2 flex min-h-6 items-center justify-between gap-4 text-[13px] text-quiet">
                {open ? (
                  <strong className="font-medium text-amber-300">Not end-to-end encrypted</strong>
                ) : (
                  <label className="flex items-center gap-2 hover:text-ink">
                    <input
                      type="checkbox"
                      checked={showPayload}
                      onChange={(e) => setShowPayload(e.target.checked)}
                      className="size-4 accent-accent"
                    />
                    What the server sees
                  </label>
                )}
                {draft.length > MAX_LENGTH - 500 && <span className="tabular-nums">{MAX_LENGTH - draft.length} left</span>}
              </div>
            </div>

          </section>

          <aside aria-label="Room" className="hidden w-80 shrink-0 flex-col overflow-y-auto border-l border-white/8 p-6 lg:flex">
            <p className={`font-display text-8xl leading-none font-medium tracking-tight tabular-nums ${urgent ? "text-accent" : ""}`}>
              {timeKnown ? formatClock(remainingMs) : "--:--"}
            </p>
            <p className="mt-3 text-sm text-quiet">until this room is deleted</p>
            <h2 className="mt-10 font-display text-xl font-medium">People</h2>
            <div className="-mx-3 mt-2 text-sm">{peopleList}</div>
            <button
              onClick={() => destroyDialog.current?.showModal()}
              disabled={!state?.name}
              className="mt-auto h-12 shrink-0 rounded-sm border border-accent/60 font-semibold text-accent hover:bg-accent hover:text-black disabled:opacity-40"
            >
              Destroy room
            </button>
          </aside>

          {open && (
            <div
              id="people"
              popover="auto"
              role="group"
              aria-label="People"
              className="fixed inset-auto top-16 left-4 w-80 max-w-[calc(100vw-2rem)] rounded-sm border border-white/15 bg-raised p-2 text-sm text-ink shadow-2xl shadow-black sm:left-20 lg:hidden"
            >
              {peopleList}
            </div>
          )}

          <dialog
            ref={destroyDialog}
            aria-labelledby="destroy-title"
            className="m-auto w-[90%] max-w-md rounded-sm border border-white/15 bg-raised p-6 text-ink backdrop:bg-black/70"
          >
            <h2 id="destroy-title" className="font-display text-2xl font-medium">
              {open ? "Vote to destroy this room?" : "Destroy this room?"}
            </h2>
            <p className="mt-3 leading-7 text-quiet">
              {open && `It takes ${votesNeeded} of ${people.length} people to agree. `}
              The room closes for everyone and its data is deleted. This can&apos;t be undone.
            </p>
            <form method="dialog" className="mt-6 flex justify-end gap-2">
              <button className="h-11 px-5 text-quiet hover:text-ink">Keep chatting</button>
              <button onClick={handleDestroyRoom} className="h-11 rounded-sm bg-accent px-5 font-semibold text-black hover:bg-white">
                {open ? "Vote" : "Destroy"}
              </button>
            </form>
          </dialog>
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
  reason: CloseReason | "nokey";
  error: string | null;
  onCreateNewRoom: () => void;
  onGoHome: () => void;
}) {
  const [title, body] = {
    expired: ["This room has expired.", "The 10 minutes ran out, so the room was deleted."],
    destroyed: ["This room was destroyed.", "It was deleted for everyone."],
    full: ["This room is full.", "Private rooms lock when the second person joins."],
    kicked: ["You were removed.", "Other people in the room voted you out or reported what you sent."],
    gone: [
      "This room is gone.",
      "It may have expired, been destroyed or never existed. Open rooms also give up your seat if you are away too long.",
    ],
    nokey: ["Missing room key", "This link is incomplete. Ask for the full link, including everything after the #."],
  }[reason];
  const canCreate = reason === "expired" || reason === "destroyed" || reason === "full";

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col items-start justify-center px-4 pb-16 sm:px-8">
      <h1 className="font-display text-3xl font-medium text-balance sm:text-6xl sm:tracking-tight">{title}</h1>
      <p className="mt-3 max-w-md leading-7 text-pretty text-quiet">{body}</p>
      <button
        onClick={canCreate ? onCreateNewRoom : onGoHome}
        className="mt-6 h-12 rounded-sm bg-accent px-6 font-semibold text-black hover:bg-white"
      >
        {canCreate ? "Create a private room" : "Back to home"}
      </button>
      {canCreate && <button onClick={onGoHome} className="mt-2 h-11 text-sm text-quiet hover:text-ink">Back to home</button>}
      {error && <p role="alert" className="mt-4 text-sm text-accent">{error}</p>}
    </div>
  );
}
