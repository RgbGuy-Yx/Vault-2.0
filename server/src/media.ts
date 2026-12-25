// No Node imports: the browser uses this too, to check what it receives.
export const MAX_MEDIA_BYTES = 1024 * 1024;
export const MAX_VOICE_SECONDS = 60;

export type MediaKind = "photo" | "voice";

/**
 * Reads the type from the bytes and ignores any claimed type. Null for everything
 * else, including SVG, HTML and video. Photos are always sent as JPEG.
 */
export function sniffMedia(bytes: Uint8Array): { kind: MediaKind; type: string } | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { kind: "photo", type: "image/jpeg" };
  const text = new TextDecoder("latin1").decode(bytes);
  if (text.startsWith("ftyp", 4) && text.includes("soun") && !text.includes("vide")) {
    return { kind: "voice", type: "audio/mp4" };
  }
  if (bytes[0] === 0x1a && text.startsWith("E\u00df\u00a3", 1) && text.slice(0, 64).includes("webm") &&
    text.includes("A_OPUS") && !/V_(VP|AV1|MPEG)/.test(text)) {
    return { kind: "voice", type: "audio/webm" };
  }
  return null;
}
