import { memo } from "react";
import type { ChatMessage } from "@/lib/chat-client";

const STATUS_TEXT = { sending: "Sending", sent: "Sent", failed: "Not sent" };

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export const MessageList = memo(function MessageList({
  messages,
  canRetry,
  showPayload,
  onRetry,
}: {
  messages: ChatMessage[];
  canRetry: boolean;
  showPayload: boolean;
  onRetry: (key: string) => void;
}) {
  const lastMine = messages.findLast((message) => message.mine)?.key;

  return (
    <div role="log">
      {messages.map((message, index) => {
        if (message.kind === "system") {
          return <p key={message.key} className="py-4 text-center text-[13px] text-balance text-quiet">{message.body}</p>;
        }
        const { mine } = message;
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
              <p className={`rounded-sm px-4 py-2.5 leading-6 whitespace-pre-wrap wrap-anywhere ${mine ? "bg-ink text-black" : "bg-raised"}`}>
                {message.body}
              </p>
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
