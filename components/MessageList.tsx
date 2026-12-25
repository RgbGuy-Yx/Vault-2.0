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
  return (
    <div className="space-y-8" role="log">
      {messages.map((message) =>
        message.kind === "system" ? (
          <p
            key={message.key}
            className="mx-auto w-fit border border-[#3b1111] bg-black/80 px-4 py-2 font-mono text-[10px] uppercase tracking-[0.14em] text-[#ff3434] animate-fade-in"
          >
            {message.body}
          </p>
        ) : (
          <div
            key={message.key}
            data-status={message.status}
            className={`flex animate-slide-up ${message.mine ? "justify-end" : "justify-start"}`}
          >
            <article className={`max-w-[82%] md:max-w-[72%] ${message.mine ? "text-right" : "text-left"}`}>
              <div
                className={`mb-2 flex items-center gap-3 font-mono text-[10px] uppercase tracking-[0.12em] text-zinc-500 ${message.mine ? "justify-end" : "justify-start"}`}
              >
                <span className="text-[#ff3434]">{message.sender}</span>
                <time>{formatTime(message.at)}</time>
              </div>
              <div className="flex flex-col gap-2 md:flex-row">
                <div className="flex-1 border border-[#ff3434] bg-[#121212]/95 px-5 py-4 text-base leading-7 text-zinc-100 shadow-[0_0_28px_rgba(0,0,0,0.45)] md:text-lg">
                  <p className="whitespace-pre-wrap wrap-anywhere">{message.body}</p>
                </div>
                {showPayload && message.payload && (
                  <div className="max-h-40 flex-1 overflow-y-auto border border-zinc-700 bg-black px-4 py-3 text-left font-mono text-xs text-zinc-400">
                    <p className="text-zinc-500">Server sees:</p>
                    <p className="wrap-anywhere">{message.payload}</p>
                  </div>
                )}
              </div>
              {message.mine && (
                <div className="mt-2 flex items-center justify-end gap-3 font-mono text-[10px] text-zinc-500">
                  <span className={message.status === "failed" ? "text-[#ff5248]" : ""}>
                    {STATUS_TEXT[message.status]}
                    {message.error && `. ${message.error}`}
                  </span>
                  {message.status === "failed" && (
                    <button
                      onClick={() => onRetry(message.key)}
                      disabled={!canRetry}
                      className="border border-[#ff3434] px-2 py-1 text-[#ff3434] disabled:opacity-40"
                    >
                      Retry
                    </button>
                  )}
                </div>
              )}
            </article>
          </div>
        ),
      )}
    </div>
  );
});
