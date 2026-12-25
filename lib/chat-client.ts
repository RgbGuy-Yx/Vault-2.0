import type {
  ChatFrame, ClientFrame, CloseReason, MediaFrame, RoomFrame, SendErrorCode, ServerFrame, Session,
} from "@/server/src/protocol";
import { MAX_VOICE_SECONDS, type MediaKind, sniffMedia } from "../server/src/media";
import { ApiFailure, destroyRoom, joinRoom } from "./api";
import { decrypt, decryptBytes, encrypt, encryptBytes } from "./crypto";
import type { MediaBytes } from "./media";

const CONNECT_TIMEOUT_MS = 10_000;
const ACK_TIMEOUT_MS = 10_000;
const MEDIA_ACK_TIMEOUT_MS = 70_000;
const CHUNK_BYTES = 16 * 1024;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 15_000;
const UNAUTHORIZED = 4001;

const SEND_ERRORS: Record<SendErrorCode, string> = {
  rate_limited: "You're sending too fast. Wait a moment.",
  unavailable: "The server couldn't send this.",
  media_type: "This file type isn't allowed.",
  media_limit: "You've reached the limit of 3 photos and 5 voice notes in this room.",
  media_off: "Photos and voice notes are switched off in open rooms.",
};

export type ChatMessage = {
  key: string;
  kind: "chat" | "system";
  /** Sort order: the server's sequence number, or Infinity until confirmed. */
  order: number;
  /** Participant ID. Empty for system messages. */
  from: string;
  sender: string;
  body: string;
  at: number;
  mine: boolean;
  status: "sending" | "sent" | "failed";
  error?: string;
  /** The payload exactly as the server handles it. */
  payload?: string;
  /** `url` is a local blob URL, freed when the room closes. */
  media?: { kind: MediaKind; url: string; seconds: number };
};

export type ChatState = {
  phase: "connecting" | "online" | "reconnecting" | "closed";
  closedReason: CloseReason | null;
  name: string | null;
  /** In this device's clock, corrected for any difference from the server's. */
  expiresAt: number | null;
  /** This participant's ID. */
  me: string | null;
  people: RoomFrame["people"];
  votes: RoomFrame["votes"];
  messages: ChatMessage[];
  /** Whether photos and voice notes can be sent here. */
  canSendMedia: boolean;
  /** Why the last connection attempt or destroy failed, if it did. */
  notice: string | null;
};

export type ChatOptions = {
  apiUrl: string;
  wsUrl: string;
  roomId: string;
  /** Null for open rooms, which are not encrypted. */
  key: CryptoKey | null;
  sessions: {
    load(roomId: string): Session | null;
    save(session: Session): void;
    clear(roomId: string): void;
  };
  /** Replaced in tests. */
  openSocket?: (url: string) => WebSocket;
};

/** Delay before retry number `attempt` (from 0): exponential, capped, with jitter. */
export function backoffDelay(attempt: number, random = Math.random()): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 10));
  return ceiling / 2 + (ceiling / 2) * random;
}

/**
 * Owns one participant's connection to one room. It keeps reconnecting until
 * the server says the room is gone or the room's time is up.
 */
export class ChatClient {
  private state: ChatState = {
    phase: "connecting", closedReason: null, name: null, expiresAt: null, me: null, people: [], votes: {}, messages: [],
    canSendMedia: false, notice: null,
  };
  private readonly listeners = new Set<() => void>();
  private session: Session | null;
  private socket: WebSocket | null = null;
  private attempts = 0;
  private joining = false;
  private stopped = false;
  private lastSeq: number | null = null;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private readonly ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What to send for each unconfirmed photo or voice note. */
  private readonly unsent = new Map<string, { bytes: MediaBytes; seconds: number }>();
  /** Media is sent one at a time: these wait for `uploading` to finish. */
  private uploads: string[] = [];
  private uploading: { cid: string; payload?: MediaBytes } | null = null;
  /** The next binary frame belongs to this one. */
  private incoming: MediaFrame | null = null;
  // Encryption is asynchronous. These chains keep messages in order.
  private outbox: Promise<void> = Promise.resolve();
  private inbox: Promise<void> = Promise.resolve();

  constructor(private readonly options: ChatOptions) {
    const saved = options.sessions.load(options.roomId);
    // The URL decides whether to encrypt. Never reuse a seat from the other kind of room.
    this.session = saved?.open === !options.key ? saved : null;
  }

  getState = (): ChatState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.expiryTimer);
    this.dropSocket();
    this.unsent.clear();
    for (const { media } of this.state.messages) if (media) URL.revokeObjectURL(media.url);
  }

  /** Skips the current wait, for example when the device comes back online. */
  retryNow(): void {
    if (this.stopped || this.socket || this.joining) return;
    clearTimeout(this.retryTimer);
    void this.connect();
  }

  send(text: string): boolean {
    const body = text.trim();
    if (!body || this.state.phase !== "online") return false;
    this.transmit(this.addMine({ body }), body);
    return true;
  }

  sendMedia(bytes: MediaBytes, seconds: number): boolean {
    const media = openMedia(bytes, seconds);
    if (!media || this.stopped) return false;
    const cid = this.addMine({ body: "", media });
    this.unsent.set(cid, { bytes, seconds });
    if (this.state.phase === "online") this.queueUpload(cid);
    else this.fail(cid, "You're offline.");
    return true;
  }

  /** Hides the item here at once. The server acts when a second person reports the same sender. */
  report(key: string): void {
    const message = this.find(key);
    if (!message?.media || !this.socket || this.state.phase !== "online") return;
    this.hideMedia((m) => m.key === key, "You reported this.");
    this.transmitFrame(this.socket, { type: "report", target: message.from });
  }

  private addMine(content: Pick<ChatMessage, "body" | "media">): string {
    const cid = crypto.randomUUID();
    this.update({
      messages: [...this.state.messages, {
        key: cid, kind: "chat", order: Infinity, from: this.session?.participantId ?? "",
        sender: "You", at: Date.now(), mine: true, status: "sending", ...content,
      }],
    });
    return cid;
  }

  private hideMedia(which: (message: ChatMessage) => boolean, body: string): void {
    this.update({
      messages: this.state.messages.map((message) => {
        if (!message.media || !which(message)) return message;
        URL.revokeObjectURL(message.media.url);
        return { ...message, body, media: undefined };
      }),
    });
  }

  /** Resends with the same ID, so a message that did arrive isn't shown twice. */
  resend(cid: string): void {
    const message = this.state.messages.find((m) => m.key === cid);
    if (message?.status !== "failed" || this.state.phase !== "online") return;
    this.patch(cid, { status: "sending", error: undefined });
    if (message.media) this.queueUpload(cid);
    else this.transmit(cid, message.body);
  }

  vote(target: string): void {
    if (!this.socket || this.state.phase !== "online") return;
    this.update({ notice: null });
    this.transmitFrame(this.socket, { type: "vote", target });
  }

  async destroy(): Promise<void> {
    if (!this.session || this.stopped) return;
    this.update({ notice: null });
    try {
      await destroyRoom(this.options.apiUrl, this.options.roomId, this.session.token);
      this.finish("destroyed");
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "gone") this.finish("gone");
      else this.update({ notice: "The room was not destroyed. Try again." });
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    if (!this.session && !this.options.key) {
      // Open rooms are joined from the home page. This seat is gone.
      this.finish("gone");
      return;
    }
    if (!this.session) {
      this.joining = true;
      try {
        const session = await joinRoom(this.options.apiUrl, this.options.roomId);
        this.options.sessions.save(session);
        this.session = session;
      } catch (error) {
        if (error instanceof ApiFailure && (error.code === "gone" || error.code === "bad_request")) {
          this.finish("gone");
        } else if (error instanceof ApiFailure && error.code === "room_full") {
          this.finish("full");
        } else {
          this.scheduleRetry(error instanceof ApiFailure ? error.message : null);
        }
        return;
      } finally {
        this.joining = false;
      }
      if (this.stopped) return;
    }
    this.openSocket(this.session);
  }

  private openSocket(session: Session): void {
    const open = this.options.openSocket ?? ((url: string) => new WebSocket(url));
    const socket = open(`${this.options.wsUrl}/ws`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.connectTimer = setTimeout(() => this.lost(socket, null), CONNECT_TIMEOUT_MS);

    socket.addEventListener("open", () => {
      this.transmitFrame(socket, { type: "auth", roomId: session.roomId, token: session.token });
    });
    socket.addEventListener("message", (event) => {
      if (socket !== this.socket) return;
      if (typeof event.data === "string") this.receive(JSON.parse(event.data) as ServerFrame);
      else this.receiveMedia(new Uint8Array(event.data as ArrayBuffer));
    });
    // An "error" event is always followed by "close".
    socket.addEventListener("close", (event) => this.lost(socket, event.code));
  }

  /** The socket failed or closed. Ignores sockets that were already replaced. */
  private lost(socket: WebSocket, code: number | null): void {
    if (socket !== this.socket) return;
    this.dropSocket();
    if (this.stopped) return;
    if (code === UNAUTHORIZED) {
      // The room exists but doesn't know this token, so join again.
      this.session = null;
      this.options.sessions.clear(this.options.roomId);
    }
    this.scheduleRetry(null);
  }

  private dropSocket(): void {
    const { socket } = this;
    this.socket = null;
    clearTimeout(this.connectTimer);
    socket?.close();
    this.incoming = null;
    const waiting = this.uploads;
    this.uploads = [];
    for (const cid of [...this.ackTimers.keys(), ...waiting]) this.fail(cid, "Connection lost before this was confirmed.");
  }

  private scheduleRetry(notice: string | null): void {
    if (this.stopped) return;
    this.update({ phase: this.state.name ? "reconnecting" : "connecting", notice });
    this.retryTimer = setTimeout(() => void this.connect(), backoffDelay(this.attempts));
    this.attempts += 1;
  }

  private receive(frame: ServerFrame): void {
    switch (frame.type) {
      case "welcome":
        this.welcome(frame);
        break;
      case "message":
        this.lastSeq = Math.max(this.lastSeq ?? 0, frame.seq);
        this.inbox = this.inbox.then(() => this.show(frame));
        break;
      case "media":
        this.lastSeq = Math.max(this.lastSeq ?? 0, frame.seq);
        this.incoming = frame;
        break;
      case "ready":
        if (this.socket && this.uploading?.cid === frame.cid) void this.stream(this.socket, this.uploading);
        break;
      case "removed":
        // Queued, so media still being opened is hidden too.
        this.inbox = this.inbox.then(() => this.hideMedia(({ from }) => from === frame.from, "Removed after reports."));
        break;
      case "room":
        this.update({ people: frame.people, votes: frame.votes });
        break;
      case "ack":
        this.confirm(frame.cid, frame.seq, frame.at);
        break;
      case "error":
        if (frame.cid === "vote") {
          this.update({ notice: "Your vote wasn't counted. Try again." });
          break;
        }
        if (frame.cid === "report") {
          this.update({ notice: "Your report wasn't counted, but the item stays hidden for you." });
          break;
        }
        this.fail(frame.cid, SEND_ERRORS[frame.code]);
        break;
      case "closed":
        this.finish(frame.reason);
        break;
    }
  }

  private welcome(frame: Extract<ServerFrame, { type: "welcome" }>): void {
    clearTimeout(this.connectTimer);
    this.attempts = 0;
    const expiresAt = frame.expiresAt - frame.now + Date.now();
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.finish("expired"), Math.max(0, expiresAt - Date.now()));

    const name = this.session?.name ?? "";
    const messages = [...this.state.messages];
    if (this.lastSeq === null) {
      messages.push(this.systemMessage(`You joined as ${name}.`, frame.seq));
    } else if (frame.seq > this.lastSeq) {
      // Messages are never stored, so they can't be fetched later.
      messages.push(this.systemMessage("Reconnected. Messages sent while you were offline can't be recovered.", frame.seq));
    }
    this.lastSeq = Math.max(this.lastSeq ?? 0, frame.seq);
    this.update({ phase: "online", name, me: frame.participantId, expiresAt, notice: null, canSendMedia: frame.media, messages: sorted(messages) });
  }

  private systemMessage(body: string, afterSeq: number): ChatMessage {
    return {
      key: crypto.randomUUID(), kind: "system", order: afterSeq + 0.5, from: "", sender: "Vault", body,
      at: Date.now(), mine: false, status: "sent",
    };
  }

  private async show(frame: ChatFrame): Promise<void> {
    if (frame.from === this.session?.participantId && this.find(frame.cid)) {
      this.confirm(frame.cid, frame.seq, frame.at);
      return;
    }
    // Sender IDs come from the server, so one participant can't reuse another's key.
    const key = `${frame.from}:${frame.cid}`;
    if (this.find(key)) return;

    let { name, body } = frame;
    if (this.options.key) try {
      const plain = await decrypt(this.options.key, frame.body);
      const split = plain.indexOf("\n");
      name = plain.slice(0, split);
      body = plain.slice(split + 1);
    } catch {
      name = "Unknown";
      body = "[This message couldn't be decrypted]";
    }
    if (this.stopped) return;
    const mine = frame.from === this.session?.participantId;
    this.update({
      messages: sorted([...this.state.messages, {
        key, kind: "chat", order: frame.seq, from: frame.from, sender: mine ? "You" : name, body, at: frame.at, mine, status: "sent",
        payload: frame.body,
      }]),
    });
  }

  private receiveMedia(bytes: MediaBytes): void {
    const frame = this.incoming;
    this.incoming = null;
    if (frame) this.inbox = this.inbox.then(() => this.showMedia(frame, bytes));
  }

  private async showMedia(frame: MediaFrame, bytes: MediaBytes): Promise<void> {
    const key = `${frame.from}:${frame.cid}`;
    if (this.find(key) || this.find(frame.cid)) return;
    let { name, seconds } = frame;
    let content: Uint8Array<ArrayBuffer> | null = bytes;
    if (this.options.key) try {
      const plain = await decryptBytes(this.options.key, bytes);
      const nameEnd = plain.indexOf(10);
      const headerEnd = plain.indexOf(10, nameEnd + 1);
      name = new TextDecoder().decode(plain.subarray(0, nameEnd));
      seconds = Number(new TextDecoder().decode(plain.subarray(nameEnd + 1, headerEnd)));
      content = plain.slice(headerEnd + 1);
    } catch {
      name = "Unknown";
      content = null;
    }
    if (this.stopped) return;
    const mine = frame.from === this.session?.participantId;
    const media = content ? openMedia(content, seconds) : undefined;
    this.update({
      messages: sorted([...this.state.messages, {
        key, kind: "chat", order: frame.seq, from: frame.from, sender: mine ? "You" : name,
        body: media ? "" : "[This attachment couldn't be opened]", at: frame.at, mine, status: "sent", media,
        payload: describe(bytes),
      }]),
    });
  }

  private queueUpload(cid: string): void {
    this.uploads.push(cid);
    if (!this.uploading) void this.nextUpload();
  }

  private async nextUpload(): Promise<void> {
    const cid = this.uploads.shift();
    const item = cid && this.unsent.get(cid);
    if (!item) return;
    const upload: { cid: string; payload?: MediaBytes } = { cid };
    this.uploading = upload;
    this.expectAck(cid, MEDIA_ACK_TIMEOUT_MS);
    const { key } = this.options;
    let payload = item.bytes;
    if (key) try {
      // The name and duration are encrypted too. The type is read from the bytes.
      const header = new TextEncoder().encode(`${this.session?.name}\n${item.seconds}\n`);
      const plain = new Uint8Array(header.length + item.bytes.length);
      plain.set(header);
      plain.set(item.bytes, header.length);
      payload = await encryptBytes(key, plain);
    } catch {
      this.fail(cid, "This couldn't be encrypted.");
      return;
    }
    // The connection may have dropped while encrypting.
    if (this.uploading !== upload || !this.socket) return;
    upload.payload = payload;
    this.patch(cid, { payload: describe(payload) });
    this.transmitFrame(this.socket, { type: "media", cid, size: payload.length, seconds: key ? 0 : item.seconds });
  }

  /** Sends in small pieces, so text messages can go in between. */
  private async stream(socket: WebSocket, upload: { payload?: MediaBytes }): Promise<void> {
    const { payload } = upload;
    if (!payload) return;
    for (let at = 0; at < payload.length; at += CHUNK_BYTES) {
      while (socket.bufferedAmount > 4 * CHUNK_BYTES) await new Promise((resolve) => setTimeout(resolve, 20));
      if (socket !== this.socket || this.uploading !== upload) return;
      socket.send(payload.subarray(at, at + CHUNK_BYTES));
    }
  }

  private expectAck(cid: string, timeoutMs: number): void {
    this.ackTimers.set(cid, setTimeout(() => {
      this.fail(cid, "The server didn't confirm this.");
      // Silence usually means a dead connection that hasn't been noticed yet.
      if (this.socket) this.lost(this.socket, null);
    }, timeoutMs));
  }

  private transmit(cid: string, body: string): void {
    this.expectAck(cid, ACK_TIMEOUT_MS);

    this.outbox = this.outbox.then(async () => {
      // Names never contain a newline, so the first one ends the name.
      const { key } = this.options;
      const payload = key ? await encrypt(key, `${this.session?.name}\n${body}`) : body;
      this.patch(cid, { payload });
      // The connection may have dropped while encrypting.
      if (!this.ackTimers.has(cid) || !this.socket) return;
      this.transmitFrame(this.socket, { type: "send", cid, body: payload });
    }).catch(() => this.fail(cid, "This couldn't be encrypted."));
  }

  private transmitFrame(socket: WebSocket, frame: ClientFrame): void {
    socket.send(JSON.stringify(frame));
  }

  private confirm(cid: string, seq: number, at: number): void {
    this.clearAck(cid);
    this.unsent.delete(cid);
    // The ack and our own copy of the message both arrive; the first one wins.
    if (this.find(cid)?.status === "sent") return;
    this.patch(cid, { status: "sent", order: seq, at, error: undefined });
  }

  private fail(cid: string, error: string): void {
    this.clearAck(cid);
    if (this.find(cid)?.status === "sending") this.patch(cid, { status: "failed", error });
  }

  private clearAck(cid: string): void {
    clearTimeout(this.ackTimers.get(cid));
    this.ackTimers.delete(cid);
    if (this.uploading?.cid !== cid) return;
    this.uploading = null;
    void this.nextUpload();
  }

  private find(key: string): ChatMessage | undefined {
    return this.state.messages.find((message) => message.key === key);
  }

  private patch(key: string, change: Partial<ChatMessage>): void {
    this.update({ messages: sorted(this.state.messages.map((m) => (m.key === key ? { ...m, ...change } : m))) });
  }

  /** The room is over: the only way the chat is ever cleared. */
  private finish(reason: CloseReason): void {
    if (this.stopped) return;
    this.stop();
    this.options.sessions.clear(this.options.roomId);
    this.session = null;
    this.update({ phase: "closed", closedReason: reason, messages: [], people: [], votes: {}, notice: null, expiresAt: null });
  }

  private update(change: Partial<ChatState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

/** Undefined unless the bytes are an allowed type. The browser never sees a type the sender chose. */
function openMedia(bytes: MediaBytes, seconds: number): ChatMessage["media"] {
  const found = sniffMedia(bytes);
  if (!found) return undefined;
  const url = URL.createObjectURL(new Blob([bytes], { type: found.type }));
  return { kind: found.kind, url, seconds: Math.min(MAX_VOICE_SECONDS, Math.max(0, Math.round(seconds) || 0)) };
}

const describe = (payload: MediaBytes) => `${Math.ceil(payload.length / 1024)} KB of encrypted data`;

/** Stable, so unconfirmed messages stay last and in the order they were typed. */
function sorted(messages: ChatMessage[]): ChatMessage[] {
  return messages.sort((a, b) => (a.order === b.order ? 0 : a.order - b.order));
}
