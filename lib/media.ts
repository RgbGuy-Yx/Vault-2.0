import { MAX_VOICE_SECONDS, sniffMedia } from "../server/src/media";

/** Leaves room under the server's 1 MB for encryption and the sender's name. */
const MAX_BYTES = 1_000_000;

export type MediaBytes = Uint8Array<ArrayBuffer>;

/** Redraws the photo as a new JPEG, which drops the location and all other metadata. */
export async function preparePhoto(file: Blob): Promise<MediaBytes> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This photo couldn't be opened. Try another one.");
  });
  try {
    for (const [side, quality] of [[1600, 0.8], [1600, 0.6], [1000, 0.6]] as const) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d")!;
      context.fillStyle = "white"; // JPEG has no transparency.
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= MAX_BYTES) return new Uint8Array(await blob.arrayBuffer());
    }
  } finally {
    bitmap.close();
  }
  throw new Error("This photo is too large to send.");
}

export type Recording = { stop(): void; cancel(): void; done: Promise<{ bytes: MediaBytes; seconds: number } | null> };

/** Asks for the microphone, and always releases it when the recording ends. */
export async function startRecording(): Promise<Recording> {
  // AAC in MP4 plays everywhere. Opus in WebM is for browsers that can't record AAC, and needs Safari 17.4+ to play.
  const mimeType = ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/mp4"]
    .find((type) => globalThis.MediaRecorder?.isTypeSupported(type));
  if (!mimeType || !navigator.mediaDevices) throw new Error("This browser can't record voice notes.");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => {
    throw new Error("Vault can't use your microphone. Allow it in your browser's settings and try again.");
  });
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 });
    const chunks: Blob[] = [];
    let cancelled = false;
    const startedAt = Date.now();
    const stop = () => {
      if (recorder.state !== "inactive") recorder.stop();
    };
    const limit = setTimeout(stop, MAX_VOICE_SECONDS * 1000);
    const done = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve())).then(async () => {
      const seconds = Math.min(MAX_VOICE_SECONDS, Math.max(1, Math.round((Date.now() - startedAt) / 1000)));
      clearTimeout(limit);
      release();
      if (cancelled) return null;
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      if (bytes.length > MAX_BYTES || sniffMedia(bytes)?.kind !== "voice") {
        throw new Error("This recording can't be sent. Try again.");
      }
      return { bytes, seconds };
    });
    recorder.addEventListener("dataavailable", (event) => chunks.push(event.data));
    recorder.start();
    return { stop, done, cancel: () => { cancelled = true; stop(); } };
  } catch (error) {
    release();
    throw error;
  }
}
