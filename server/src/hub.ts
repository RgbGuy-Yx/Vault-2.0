import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import { TokenBucket } from "./limits.js";
import { log } from "./log.js";
import { sniffMedia } from "./media.js";
import type { ChatFrame, CloseReason, MediaFrame, RemovedFrame, RoomFrame, SendErrorCode, ServerFrame } from "./protocol.js";
import type { ChannelEvent, Member, Store } from "./store.js";
import { isBody, parseFrame } from "./validate.js";

const AUTH_TIMEOUT_MS = 10_000;
/** How long an open-room seat is kept for someone who disconnected. */
const SEAT_GRACE_MS = 30_000;
const PING_INTERVAL_MS = 25_000;
/** Room for a few photos on a slow connection. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 60_000;
/** Unfinished uploads across all rooms, so they can't use up the memory. */
const MAX_UPLOADING_BYTES = 64 * 1024 * 1024;
const MAX_SOCKETS_PER_PARTICIPANT = 5;
const MAX_CONSECUTIVE_REJECTIONS = 50;

/** WebSocket close codes. The browser reconnects after all but ROOM_CLOSED. */
export const CloseCode = {
  RESTARTING: 1012,
  TRY_LATER: 1013,
  POLICY: 1008,
  ROOM_CLOSED: 4000,
  UNAUTHORIZED: 4001,
} as const;

type RoomEvent = ChatFrame | MediaFrame | RoomFrame | RemovedFrame;

type Upload = { cid: string; seconds: number; bytes: Buffer; filled: number; timer: NodeJS.Timeout };

type Connection = {
  id: string;
  socket: WebSocket;
  alive: boolean;
  rejected: number;
  authTimer: NodeJS.Timeout;
  room?: LocalRoom;
  member?: Member;
  /** Version of the people and votes when this socket joined. Older ones are ignored. */
  rev: number;
  /** Frames that arrive while the token is being checked. */
  held: { frame: RoomEvent; bytes?: Buffer }[];
  upload?: Upload;
  /** Keeps one participant's sends in order. */
  queue: Promise<void>;
};

/** The sockets this process holds for a room. Everything else is in Redis. */
type LocalRoom = {
  id: string;
  connections: Set<Connection>;
  buckets: Map<string, TokenBucket>;
  subscribed: Promise<void>;
  expiryTimer?: NodeJS.Timeout;
};

export class Hub {
  private readonly rooms = new Map<string, LocalRoom>();
  private readonly connections = new Set<Connection>();
  private readonly pingTimer = setInterval(() => this.pingAll(), PING_INTERVAL_MS).unref();

  private uploadingBytes = 0;

  constructor(private readonly store: Store, private readonly mediaInOpenRooms: boolean) {
    store.onEvent = (roomId, event) => this.handleEvent(roomId, event);
    store.onInterrupted = () => this.disconnectAll();
  }

  accept(socket: WebSocket): void {
    const connection: Connection = {
      id: randomUUID(),
      socket,
      alive: true,
      rejected: 0,
      rev: 0,
      held: [],
      queue: Promise.resolve(),
      authTimer: setTimeout(() => socket.close(CloseCode.TRY_LATER), AUTH_TIMEOUT_MS),
    };
    this.connections.add(connection);

    // Attached before any await, so early errors and disconnects are never missed.
    socket.on("error", (error) => log("socket_error", error));
    socket.on("close", () => {
      clearTimeout(connection.authTimer);
      this.connections.delete(connection);
      this.leave(connection);
    });
    socket.on("pong", () => {
      connection.alive = true;
    });
    socket.on("message", (data, isBinary) => this.receive(connection, data, isBinary));
  }

  /** Clients reconnect and resynchronise on their own. */
  disconnectAll(): void {
    for (const { socket } of this.connections) socket.close(CloseCode.RESTARTING);
  }

  stop(): void {
    clearInterval(this.pingTimer);
    this.disconnectAll();
  }

  private receive(connection: Connection, data: RawData, isBinary: boolean): void {
    const { socket, member, room } = connection;
    if (socket.readyState !== WebSocket.OPEN) return;

    if (isBinary && connection.upload && member && room) {
      this.receiveChunk(connection, room, member, connection.upload, data as Buffer);
      return;
    }
    const frame = isBinary ? null : parseFrame(data.toString());
    if (frame?.type === "auth" && !room) {
      void this.authenticate(connection, frame.roomId, frame.token).catch((error) => {
        log("auth_failed", error);
        socket.close(CloseCode.TRY_LATER);
      });
      return;
    }
    if (!frame || frame.type === "auth" || !member || !room ||
      (frame.type === "send" && !isBody(frame.body, member.open))) {
      socket.close(CloseCode.POLICY);
      return;
    }

    const cid = "cid" in frame ? frame.cid : frame.type;
    const bucket = frame.type === "media"
      ? this.bucketFor(room, `media:${member.participantId}`, 3, 0.1)
      : this.bucketFor(room, member.participantId, 5, 2.5);
    if (!bucket.take()) {
      connection.rejected += 1;
      if (connection.rejected > MAX_CONSECUTIVE_REJECTIONS) socket.close(CloseCode.POLICY);
      else this.send(connection, { type: "error", code: "rate_limited", cid });
      return;
    }
    connection.rejected = 0;
    if (frame.type === "media") {
      this.startUpload(connection, member, frame);
      return;
    }
    connection.queue = connection.queue.then(() => frame.type === "send"
      ? this.publish(connection, room, member, cid, frame.body)
      : this.store[frame.type](room.id, member.tokenHash, frame.target).catch((error) => {
        log(`${frame.type}_failed`, error);
        this.send(connection, { type: "error", code: "unavailable", cid });
      }));
  }

  private startUpload(
    connection: Connection, member: Member, { cid, size, seconds }: { cid: string; size: number; seconds: number },
  ): void {
    const refuse = (code: SendErrorCode) => this.send(connection, { type: "error", code, cid });
    if (connection.upload) return connection.socket.close(CloseCode.POLICY);
    if (member.open && !this.mediaInOpenRooms) return refuse("media_off");
    if (this.uploadingBytes + size > MAX_UPLOADING_BYTES) return refuse("unavailable");
    this.uploadingBytes += size;
    connection.upload = {
      cid, seconds, bytes: Buffer.alloc(size), filled: 0,
      timer: setTimeout(() => connection.socket.close(CloseCode.TRY_LATER), UPLOAD_TIMEOUT_MS),
    };
    this.send(connection, { type: "ready", cid });
  }

  private receiveChunk(connection: Connection, room: LocalRoom, member: Member, upload: Upload, chunk: Buffer): void {
    if (chunk.length === 0 || upload.filled + chunk.length > upload.bytes.length) {
      connection.socket.close(CloseCode.POLICY);
      return;
    }
    upload.filled += chunk.copy(upload.bytes, upload.filled);
    if (upload.filled < upload.bytes.length) return;
    this.endUpload(connection);
    connection.queue = connection.queue.then(() => this.relay(connection, room, member, upload));
  }

  private endUpload(connection: Connection): void {
    if (!connection.upload) return;
    clearTimeout(connection.upload.timer);
    this.uploadingBytes -= connection.upload.bytes.length;
    connection.upload = undefined;
  }

  /**
   * Passes media straight to the sockets here, so it never touches Redis.
   * shortcut: people connected to another server don't get it. Send it between
   * servers directly before running more than one.
   */
  private async relay(
    connection: Connection, room: LocalRoom, member: Member, { cid, seconds, bytes }: Upload,
  ): Promise<void> {
    const kind = sniffMedia(bytes)?.kind ?? null;
    // Open rooms take only known types. Private rooms take only ciphertext, which looks like none.
    if (member.open !== (kind !== null)) {
      this.send(connection, { type: "error", code: "media_type", cid });
      return;
    }
    try {
      const at = Date.now();
      const seq = await this.store.numberMedia(room.id, member.tokenHash, kind);
      if (seq === "gone") return this.dismiss(connection, "gone");
      if (seq === "limit") return this.send(connection, { type: "error", code: "media_limit", cid });
      const frame: MediaFrame = {
        type: "media", seq, cid, from: member.participantId, name: member.name, seconds, at,
      };
      for (const other of [...room.connections]) {
        if (other === connection) continue;
        if (other.member) this.deliver(other, frame, bytes);
        else other.held.push({ frame, bytes });
      }
      this.send(connection, { type: "ack", cid, seq, at });
    } catch (error) {
      log("media_failed", error);
      this.send(connection, { type: "error", code: "unavailable", cid });
    }
  }

  private async authenticate(connection: Connection, roomId: string, token: string): Promise<void> {
    // Subscribe first and hold messages, so none fall between the check and the welcome.
    const room = this.enter(connection, roomId);
    await room.subscribed;
    const access = await this.store.authenticate(roomId, token, connection.id);
    if (connection.room !== room || connection.socket.readyState !== WebSocket.OPEN) return;

    if (access.status !== "ok") {
      if (access.status === "gone") this.dismiss(connection, "gone");
      else connection.socket.close(CloseCode.UNAUTHORIZED);
      return;
    }

    const { member, expiresAt, seq, rev } = access;
    const own = [...room.connections].filter((c) => c.member?.participantId === member.participantId);
    if (own.length >= MAX_SOCKETS_PER_PARTICIPANT) {
      connection.socket.close(CloseCode.TRY_LATER);
      return;
    }

    clearTimeout(connection.authTimer);
    connection.member = member;
    connection.rev = rev;
    room.expiryTimer ??= setTimeout(() => this.closeRoom(room, "expired"), expiresAt - Date.now());
    this.send(connection, {
      type: "welcome", participantId: member.participantId, name: member.name, expiresAt, now: Date.now(), seq,
      media: !member.open || this.mediaInOpenRooms,
    });
    for (const { frame, bytes } of connection.held) {
      if (!("seq" in frame) || frame.seq > seq) this.deliver(connection, frame, bytes);
    }
    connection.held = [];
  }

  private async publish(
    connection: Connection, room: LocalRoom, member: Member, cid: string, body: string,
  ): Promise<void> {
    try {
      const at = Date.now();
      const seq = await this.store.publish(room.id, member.tokenHash, {
        cid, body, at, from: member.participantId, name: member.name,
      });
      if (seq === null) this.dismiss(connection, "gone");
      else this.send(connection, { type: "ack", cid, seq, at });
    } catch (error) {
      log("publish_failed", error);
      this.send(connection, { type: "error", code: "unavailable", cid });
    }
  }

  private handleEvent(roomId: string, event: ChannelEvent): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (event.type === "destroyed") {
      this.closeRoom(room, "destroyed");
      return;
    }
    for (const connection of [...room.connections]) {
      if (connection.member) this.deliver(connection, event.frame);
      else connection.held.push({ frame: event.frame });
    }
  }

  private deliver(connection: Connection, frame: RoomEvent, bytes?: Buffer): void {
    if (frame.type === "room") {
      if (frame.rev < connection.rev) return;
      if (!frame.people.some(({ id }) => id === connection.member?.participantId)) {
        this.dismiss(connection, "kicked");
        return;
      }
    }
    this.send(connection, frame);
    if (bytes && connection.socket.readyState === WebSocket.OPEN) connection.socket.send(bytes);
  }

  /**
   * shortcut: timers live in this process, so if it stops, the seats of people
   * who don't come back stay taken until the room expires. Move them to Redis if
   * restarts become frequent.
   */
  releaseSeatLater(roomId: string, tokenHash: string, connectionId = ""): void {
    setTimeout(() => {
      const here = [...(this.rooms.get(roomId)?.connections ?? [])];
      if (here.some(({ member }) => member?.tokenHash === tokenHash)) return;
      this.store.leave(roomId, tokenHash, connectionId).catch((error) => log("leave_failed", error));
    }, SEAT_GRACE_MS).unref();
  }

  private closeRoom(room: LocalRoom, reason: CloseReason): void {
    for (const connection of [...room.connections]) this.dismiss(connection, reason);
  }

  private dismiss(connection: Connection, reason: CloseReason): void {
    this.send(connection, { type: "closed", reason });
    connection.socket.close(CloseCode.ROOM_CLOSED);
    this.leave(connection);
  }

  private enter(connection: Connection, roomId: string): LocalRoom {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        id: roomId,
        connections: new Set(),
        buckets: new Map(),
        subscribed: this.store.subscribe(roomId),
      };
      this.rooms.set(roomId, room);
    }
    room.connections.add(connection);
    connection.room = room;
    return room;
  }

  private leave(connection: Connection): void {
    this.endUpload(connection);
    const { room, member } = connection;
    if (!room) return;
    if (member?.open) this.releaseSeatLater(room.id, member.tokenHash, connection.id);
    connection.room = undefined;
    connection.member = undefined;
    room.connections.delete(connection);
    if (room.connections.size > 0) return;

    clearTimeout(room.expiryTimer);
    this.rooms.delete(room.id);
    this.store.unsubscribe(room.id).catch((error) => log("unsubscribe_failed", error));
  }

  private bucketFor(room: LocalRoom, key: string, burst: number, perSecond: number): TokenBucket {
    // Keyed by participant, so reconnecting does not refill it.
    let bucket = room.buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(burst, perSecond);
      room.buckets.set(key, bucket);
    }
    return bucket;
  }

  private send({ socket }: Connection, frame: ServerFrame): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.terminate();
      return;
    }
    socket.send(JSON.stringify(frame));
  }

  /** Protocol-level pings: they find dead sockets without touching Redis. */
  private pingAll(): void {
    for (const connection of this.connections) {
      if (!connection.alive) {
        connection.socket.terminate();
        continue;
      }
      connection.alive = false;
      connection.socket.ping();
    }
  }
}
