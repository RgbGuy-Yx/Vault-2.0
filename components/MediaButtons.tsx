"use client";

import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { errorText } from "@/lib/api";
import { type MediaBytes, preparePhoto, type Recording, startRecording } from "@/lib/media";
import { MAX_VOICE_SECONDS, type MediaKind, sniffMedia } from "@/server/src/media";
import { formatSeconds } from "./MessageList";

type Step =
  | { name: "working" | "warning" }
  | { name: "recording"; seconds: number }
  | { name: "preview"; kind: MediaKind; bytes: MediaBytes; seconds: number; url: string }
  | { name: "error"; text: string };

const TITLES: Record<Step["name"], string> = {
  working: "One moment",
  warning: "Your voice can reveal who you are",
  recording: "Recording",
  preview: "Ready to send?",
  error: "That didn\u2019t work",
};

const ICONS = {
  photo: "M4 5h16v14H4zM4 16l4.5-4.5 4 4 2.5-2.5 5 5M15.5 9.5h.01",
  camera: "M4 8h3.5L9 5.5h6L16.5 8H20v11H4zM12 16.5a3.25 3.25 0 1 0 0-6.5 3.25 3.25 0 0 0 0 6.5",
  mic: "M12 14.5a3 3 0 0 0 3-3v-5a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3M6 11.5a6 6 0 0 0 12 0M12 17.5V21",
};

const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <svg aria-hidden viewBox="0 0 24 24" className="size-6 fill-none stroke-current stroke-[1.75] [stroke-linecap:round] [stroke-linejoin:round]">
    <path d={ICONS[name]} />
  </svg>
);

export function MediaButtons({
  open,
  showMic,
  disabled,
  onSend,
}: {
  open: boolean;
  /** False while there is text to send: Send takes its place, and the camera makes room for typing. */
  showMic: boolean;
  disabled: boolean;
  onSend: (bytes: MediaBytes, seconds: number) => void;
}) {
  const [step, setStep] = useState<Step>({ name: "working" });
  const [warned, setWarned] = useState(false);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const recording = useRef<Recording | null>(null);
  const previewUrl = useRef("");
  /** Changes when the dialog closes, so work that finishes later is dropped. */
  const attempt = useRef(0);

  const reset = () => {
    attempt.current += 1;
    recording.current?.cancel();
    recording.current = null;
    URL.revokeObjectURL(previewUrl.current);
  };
  // Leaving the room also releases the microphone.
  useEffect(() => reset, []);

  /** Runs `work` in the dialog, then previews what it made. */
  const prepare = async (work: (current: () => boolean) => Promise<{ bytes: MediaBytes; seconds: number } | null>) => {
    reset();
    const mine = attempt.current;
    const current = () => attempt.current === mine;
    setStep({ name: "working" });
    if (!dialog.current?.open) dialog.current?.showModal();
    try {
      const result = await work(current);
      if (!result || !current()) return;
      const { kind, type } = sniffMedia(result.bytes)!;
      previewUrl.current = URL.createObjectURL(new Blob([result.bytes], { type }));
      setStep({ name: "preview", kind, ...result, url: previewUrl.current });
    } catch (error) {
      if (current()) setStep({ name: "error", text: errorText(error) });
    }
  };

  const pickPhoto = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // So the same photo can be picked again.
    if (file) void prepare(async () => ({ bytes: await preparePhoto(file), seconds: 0 }));
  };

  const record = () => prepare(async (current) => {
    const started = await startRecording();
    if (!current()) {
      started.cancel();
      return null;
    }
    recording.current = started;
    setStep({ name: "recording", seconds: 0 });
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (current()) setStep({ name: "recording", seconds: Math.floor((Date.now() - startedAt) / 1000) });
    }, 250);
    return started.done.finally(() => clearInterval(timer));
  });

  const openVoice = () => {
    if (!open || warned) return void record();
    setStep({ name: "warning" });
    dialog.current?.showModal();
  };

  const send = () => {
    if (step.name !== "preview") return;
    dialog.current?.close();
    onSend(step.bytes, step.seconds);
  };

  const control = "relative grid size-11 shrink-0 cursor-pointer place-items-center rounded-sm text-quiet hover:text-ink has-disabled:cursor-default has-disabled:opacity-40 has-focus-visible:outline-2 disabled:opacity-40";
  const primary = "h-11 rounded-sm bg-accent px-5 font-semibold text-black hover:bg-white";

  return (
    <div className="flex shrink-0 items-center">
      <label title="Photo" className={control}>
        <Icon name="photo" />
        <input type="file" aria-label="Photo" accept="image/*" disabled={disabled} onChange={pickPhoto} className="sr-only" />
      </label>
      {/* Some Android photo pickers have no camera. Computers ignore `capture`, so hide it there. */}
      <label title="Camera" className={`${control} pointer-fine:hidden ${showMic ? "" : "hidden"}`}>
        <Icon name="camera" />
        <input type="file" aria-label="Camera" accept="image/*" capture="environment" disabled={disabled} onChange={pickPhoto} className="sr-only" />
      </label>
      {showMic && (
        <button
          type="button"
          aria-label="Voice note"
          title="Voice note"
          disabled={disabled}
          onClick={openVoice}
          className="grid h-11 w-12 shrink-0 cursor-pointer place-items-center rounded-sm bg-accent text-black hover:bg-white disabled:cursor-default disabled:bg-white/8 disabled:text-quiet"
        >
          <Icon name="mic" />
        </button>
      )}

      <dialog
        ref={dialog}
        onClose={() => {
          reset();
          setStep({ name: "working" });
        }}
        aria-labelledby="media-title"
        className="m-auto w-[90%] max-w-md rounded-sm border border-white/15 bg-raised p-6 text-base text-ink backdrop:bg-black/70"
      >
        <h2 id="media-title" className="font-display text-2xl font-medium">{TITLES[step.name]}</h2>
        <div className="mt-3 leading-7 text-quiet">
          {step.name === "warning" && "Everyone in this room is a stranger, and someone who knows you could recognize you. Voice notes here are not end-to-end encrypted."}
          {step.name === "error" && <p role="alert">{step.text}</p>}
          {step.name === "recording" && (
            <p className="tabular-nums">
              <span className="font-display text-4xl text-accent">{formatSeconds(step.seconds)}</span> of {formatSeconds(MAX_VOICE_SECONDS)}
            </p>
          )}
          {step.name === "preview" && (step.kind === "photo"
            // eslint-disable-next-line @next/next/no-img-element -- a local blob, which next/image can't load
            ? <img src={step.url} alt="The photo you are about to send" className="max-h-[50dvh] rounded-sm" />
            : <audio controls src={step.url} aria-label="Your voice note" className="w-full" />)}
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={() => dialog.current?.close()} className="h-11 px-5 text-quiet hover:text-ink">Cancel</button>
          {step.name === "warning" && (
            <button type="button" onClick={() => { setWarned(true); void record(); }} className={primary}>Record anyway</button>
          )}
          {step.name === "recording" && (
            <button type="button" onClick={() => recording.current?.stop()} className={primary}>Stop</button>
          )}
          {step.name === "preview" && <button type="button" onClick={send} className={primary}>Send {step.kind === "photo" ? "photo" : "voice note"}</button>}
        </div>
      </dialog>
    </div>
  );
}
