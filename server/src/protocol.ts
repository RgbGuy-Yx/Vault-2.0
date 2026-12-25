// The contract between the browser and the server. Types only: the web app
// imports this file with `import type`, so nothing here may exist at runtime.

/** Returned by create and join. Contains the only copy of the token. */
export type Session = {
  roomId: string;
  participantId: string;
  token: string;
  /** Empty for private rooms: names travel inside the encrypted messages. */
  name: string;
  open: boolean;
  expiresAt: number;
  /** Server clock, so the browser can correct its countdown. */
  now: number;
};

export type ApiErrorCode =
  | "bad_request"
  | "forbidden"
  | "gone"
  | "not_found"
  | "rate_limited"
  | "room_full"
  | "too_large"
  | "unauthorized"
  | "unavailable";

export type ClientFrame =
  /** Must be the first frame on every socket. */
  | { type: "auth"; roomId: string; token: string }
  /** `cid` is a UUID chosen by the sender; a retry reuses it. */
  | { type: "send"; cid: string; body: string }
  /** Open rooms only. `target` is a participant ID to kick, or "room" to destroy. */
  | { type: "vote"; target: string };

export type ChatFrame = {
  type: "message";
  seq: number;
  cid: string;
  from: string;
  name: string;
  body: string;
  at: number;
};

/** Sent whenever people or votes change. `votes` counts them by target. */
export type RoomFrame = {
  type: "room";
  rev: number;
  people: { id: string; name: string }[];
  votes: Record<string, number>;
};

export type ServerFrame =
  | {
      type: "welcome";
      participantId: string;
      name: string;
      expiresAt: number;
      now: number;
      /** Sequence number of the latest message sent before this socket joined. */
      seq: number;
    }
  | ChatFrame
  | RoomFrame
  | { type: "ack"; cid: string; seq: number; at: number }
  | { type: "error"; code: "rate_limited" | "unavailable"; cid: string | "vote" }
  | { type: "closed"; reason: CloseReason };

/**
 * `gone`: no such room now. It expired, was destroyed or never existed.
 * `full`: every seat is taken.
 */
export type CloseReason = "expired" | "destroyed" | "gone" | "full" | "kicked";
