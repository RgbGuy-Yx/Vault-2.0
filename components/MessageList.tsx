import { memo, useRef, useState } from "react";
import type { ChatMessage } from "@/lib/chat-client";

const STATUS_TEXT = { sending: "Sending", sent: "Sent", failed: "Not sent" };

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export const formatSeconds = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Photo({ url, sender, covered }: { url: string; sender: string; covered: boolean }) {
  const [shown, setShown] = useState(!covered);
  const full = useRef<HTMLDialogElement | null>(null);
  const alt = `Photo from ${sender}`;
  /* eslint-disable @next/next/no-img-element -- local blobs, which next/image can't load */
  return (
    <>
      <button
        onClick={() => (shown ? full.current?.showModal() : setShown(true))}
        aria-label={shown ? `${alt}. View full screen` : `Hidden photo from ${sender}. Tap to view`}
        className="relative overflow-hidden rounded-sm"
      >
        <img src={url} alt="" className={`max-h-72 min-h-24 min-w-32 object-cover ${shown ? "" : "scale-110 blur-2xl"}`} />
        {!shown && <span className="absolute inset-0 grid place-items-center bg-black/50 text-sm font-semibold text-ink">Tap to view</span>}
      </button>
      <dialog ref={full} aria-label={alt} className="m-auto max-h-dvh max-w-[100vw] bg-transparent backdrop:bg-black/90">
        <button onClick={() => full.current?.close()} aria-label="Close photo" className="block">
          <img src={url} alt={alt} className="max-h-dvh max-w-full object-contain" />
        </button>
      </dialog>
    </>
  );
  /* eslint-enable @next/next/no-img-element */
}

export const MessageList = memo(function MessageList({
  messages,
  open,
  canRetry,
  showPayload,
  onRetry,
  onReport,
}: {
  messages: ChatMessage[];
  open: boolean;
  canRetry: boolean;
  showPayload: boolean;
  onRetry: (key: string) => void;
  onReport: (key: string) => void;
}) {
  const lastMine = messages.findLast((message) => message.mine)?.key;

  return (
    <div role="log">
      {messages.map((message, index) => {
        if (message.kind === "system") {
          return <p key={message.key} className="py-4 text-center text-[13px] text-balance text-quiet">{message.body}</p>;
        }
        const { mine, media } = message;
        const startsGroup = messages[index - 1]?.from !== message.from;
        return (
          <div
            key={message.key}
            data-status={message.status}
            className={`flex motion-safe:animate-slide-up ${mine ? "justify-end" : "justify-start"} ${startsGroup ? "pt-5" : "pt-1"}`}
          >
            <article className={`flex max-w-[85%] min-w-0 flex-col sm:max-w-[75%] ${mine ? "items-end" : "items-start"}`}>
              {startsGroup && (
                <div className="mb-1.5 flex gap-2 text-[13px] text-quiet">
                  <span className={mine ? "sr-only" : "font-semibold text-ink"}>{mine ? "You" : message.sender}</span>
                  <time>{formatTime(message.at)}</time>
                </div>
              )}
              {media?.kind === "photo" && <Photo url={media.url} sender={message.sender} covered={open && !mine} />}
              {media?.kind === "voice" && (
                <div className={`flex items-center gap-3 rounded-sm p-2 ${mine ? "bg-ink text-black" : "bg-raised"}`}>
                  <audio controls preload="metadata" src={media.url} aria-label={`Voice note from ${message.sender}`} className="h-11 w-56 max-w-full min-w-0" />
                  <span className="pr-2 text-sm tabular-nums">{formatSeconds(media.seconds)}</span>
                </div>
              )}
              {media && open && !mine && (
                <button
                  onClick={() => onReport(message.key)}
                  disabled={!canRetry}
                  aria-label={`Report this ${media.kind === "photo" ? "photo" : "voice note"} from ${message.sender}`}
                  className="h-11 text-[13px] text-quiet hover:text-ink disabled:opacity-40"
                >
                  Report
                </button>
              )}
              {!media && <p className={`rounded-sm px-4 py-2.5 leading-6 whitespace-pre-wrap wrap-anywhere ${mine ? "bg-ink text-black" : "bg-raised"}`}>
                {message.body}
              </p>}
              {showPayload && message.payload && (
                <div className="mt-1.5 mb-2 max-h-40 overflow-y-auto border-l-2 border-accent pl-3 text-[13px] text-quiet">
                  <p>Server sees</p>
                  <p className="font-mono leading-5 wrap-anywhere">{message.payload}</p>
                </div>
              )}
              {mine && (message.status !== "sent" || message.key === lastMine) && (
                <div className="mt-1 flex items-center gap-3 text-[13px] text-quiet">
                  <span className={message.status === "failed" ? "text-accent" : ""}>
                    {STATUS_TEXT[message.status]}
                    {message.error && `. ${message.error}`}
                  </span>
                  {message.status === "failed" && (
                    <button
                      onClick={() => onRetry(message.key)}
                      disabled={!canRetry}
                      className="h-11 font-semibold text-ink underline underline-offset-4 disabled:opacity-40"
                    >
                      Send again
                    </button>
                  )}
                </div>
              )}
            </article>
          </div>
        );
      })}
    </div>
  );
});
