import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Redis, type RedisOptions, type Result } from "ioredis";
import { log } from "./log.js";
import type { ChatFrame, Session } from "./protocol.js";

/*
 * A room is one Redis hash, so it lives and dies as a unit:
 *   exp            when the room closes (ms)
 *   seq            sequence number of the latest message
 *   members        how many participants have joined
 *   t:<tokenHash>  "<participantId>|<name>"
 *   u:<name>       marks a name as taken
 * Messages are never stored. They are only published to the room's channel.
 */
const MAX_MEMBERS = 50;
const NAME_PREFIXES = ["ghost", "ember", "nova", "drift", "atlas", "vector"];
const CLOSED = "closed";

const SCRIPTS = {
  vaultCreate: {
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'exp', ARGV[1], 'seq', 0, 'members', 1, 't:' .. ARGV[2], ARGV[3] .. '|' .. ARGV[4], 'u:' .. ARGV[4], 1)
redis.call('PEXPIREAT', KEYS[1], ARGV[1])
return 1`,
  },
  // Takes several candidate names and uses the first one that is free.
  vaultJoin: {
    numberOfKeys: 1,
    lua: `
local room = redis.call('HMGET', KEYS[1], 'exp', 'members')
if not room[1] then return {'gone'} end
if tonumber(room[2]) >= tonumber(ARGV[3]) then return {'full'} end
for i = 4, #ARGV do
  if redis.call('HSETNX', KEYS[1], 'u:' .. ARGV[i], 1) == 1 then
    redis.call('HINCRBY', KEYS[1], 'members', 1)
    redis.call('HSET', KEYS[1], 't:' .. ARGV[1], ARGV[2] .. '|' .. ARGV[i])
    return {'ok', room[1], ARGV[i]}
  end
end
return {'full'}`,
  },
  // Numbers and publishes in one step, so every container sees the same order.
  vaultSend: {
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local seq = redis.call('HINCRBY', KEYS[1], 'seq', 1)
redis.call('PUBLISH', ARGV[1], seq .. '|' .. ARGV[2])
return seq`,
  },
  vaultDestroy: {
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'gone' end
if redis.call('HEXISTS', KEYS[1], 't:' .. ARGV[1]) == 0 then return 'denied' end
redis.call('DEL', KEYS[1])
redis.call('PUBLISH', ARGV[2], '${CLOSED}')
return 'ok'`,
  },
  vaultLimit: {
    numberOfKeys: 1,
    lua: `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return count`,
  },
};

declare module "ioredis" {
  interface RedisCommander<Context> {
    vaultCreate(key: string, ...args: (string | number)[]): Result<number, Context>;
    vaultJoin(key: string, ...args: (string | number)[]): Result<string[], Context>;
    vaultSend(key: string, channel: string, message: string): Result<number, Context>;
    vaultDestroy(key: string, tokenHash: string, channel: string): Result<string, Context>;
    vaultLimit(key: string, windowMs: number): Result<number, Context>;
  }
}

export type Member = { participantId: string; name: string };
export type Access =
  | { status: "ok"; member: Member; expiresAt: number; seq: number }
  | { status: "gone" | "denied" };

export type ChannelEvent =
  | { type: "message"; frame: ChatFrame }
  | { type: "destroyed" };

const roomKey = (roomId: string) => `room:${roomId}`;
const channelOf = (roomId: string) => `events:${roomId}`;
const hashToken = (token: string) => createHash("sha256").update(token).digest("base64url");
const randomName = () =>
  `${NAME_PREFIXES[randomInt(NAME_PREFIXES.length)]}_${String(randomInt(10_000)).padStart(4, "0")}`;

export class Store {
  private readonly commands: Redis;
  private readonly subscriber: Redis;
  private readonly addressKey: string;
  private subscriberWasReady = false;

  /** Called for every message or destroy in a subscribed room. */
  onEvent: (roomId: string, event: ChannelEvent) => void = () => {};
  /** Called when the event stream was interrupted and events may be missing. */
  onInterrupted: () => void = () => {};

  constructor(redisUrl: string) {
    const shared: RedisOptions = {
      // RESP2 without maintenance notices: the plainest dialect, for Upstash.
      protocol: 2,
      maintNotifications: "disabled",
      disableClientInfo: true,
      keepAlive: 10_000,
      // The same outage must not make every container reconnect at once.
      retryStrategy: (attempt) => Math.min(200 * 2 ** Math.min(attempt, 5), 5_000) * (0.5 + Math.random() / 2),
    };
    // Fail fast: callers report the failure and the browser retries.
    this.commands = new Redis(redisUrl, {
      ...shared,
      scripts: SCRIPTS,
      commandTimeout: 4_000,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
    });
    this.subscriber = new Redis(redisUrl, { ...shared, maxRetriesPerRequest: null });
    this.addressKey = createHash("sha256").update(redisUrl).digest("base64url");

    this.commands.on("error", (error) => log("redis_error", error));
    this.subscriber.on("error", (error) => log("redis_subscriber_error", error));
    this.subscriber.on("ready", () => {
      if (this.subscriberWasReady) this.onInterrupted();
      this.subscriberWasReady = true;
    });
    this.subscriber.on("message", (channel: string, payload: string) => {
      const roomId = channel.slice(channel.indexOf(":") + 1);
      if (payload === CLOSED) {
        this.onEvent(roomId, { type: "destroyed" });
        return;
      }
      const split = payload.indexOf("|");
      const message = JSON.parse(payload.slice(split + 1)) as Omit<ChatFrame, "type" | "seq">;
      this.onEvent(roomId, {
        type: "message",
        frame: { type: "message", seq: Number(payload.slice(0, split)), ...message },
      });
    });
  }

  /** Uses the connection state, so health checks cost no Redis commands. */
  get healthy(): boolean {
    return this.commands.status === "ready" && this.subscriber.status === "ready";
  }

  async createRoom(ttlMs: number): Promise<Session> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const now = Date.now();
      const roomId = randomBytes(6).toString("base64url");
      const token = randomBytes(32).toString("base64url");
      const participantId = randomUUID();
      const name = randomName();
      const expiresAt = now + ttlMs;
      const created = await this.commands.vaultCreate(
        roomKey(roomId), expiresAt, hashToken(token), participantId, name,
      );
      if (created === 1) return { roomId, participantId, token, name, expiresAt, now };
    }
    throw new Error("No free room ID");
  }

  async joinRoom(roomId: string): Promise<Session | "gone" | "full"> {
    const token = randomBytes(32).toString("base64url");
    const participantId = randomUUID();
    const names = Array.from({ length: 5 }, randomName);
    const [status, expiresAt, name] = await this.commands.vaultJoin(
      roomKey(roomId), hashToken(token), participantId, MAX_MEMBERS, ...names,
    );
    const now = Date.now();
    if (status === "full") return "full";
    if (status !== "ok" || !name || Number(expiresAt) <= now) return "gone";
    return { roomId, participantId, token, name, expiresAt: Number(expiresAt), now };
  }

  async authenticate(roomId: string, token: string): Promise<Access> {
    const [exp, seq, member] = await this.commands.hmget(
      roomKey(roomId), "exp", "seq", `t:${hashToken(token)}`,
    );
    if (!exp || Number(exp) <= Date.now()) return { status: "gone" };
    if (!member) return { status: "denied" };
    const split = member.indexOf("|");
    return {
      status: "ok",
      member: { participantId: member.slice(0, split), name: member.slice(split + 1) },
      expiresAt: Number(exp),
      seq: Number(seq),
    };
  }

  /** One Redis command. Returns the sequence number, or null if the room is gone. */
  async publish(roomId: string, message: Omit<ChatFrame, "type" | "seq">): Promise<number | null> {
    const seq = await this.commands.vaultSend(roomKey(roomId), channelOf(roomId), JSON.stringify(message));
    return seq === 0 ? null : seq;
  }

  async destroyRoom(roomId: string, token: string): Promise<"ok" | "gone" | "denied"> {
    const result = await this.commands.vaultDestroy(roomKey(roomId), hashToken(token), channelOf(roomId));
    return result as "ok" | "gone" | "denied";
  }

  /** The address is stored only as a keyed hash, for one minute. */
  async withinLimit(action: string, address: string, perMinute: number): Promise<boolean> {
    const id = createHmac("sha256", this.addressKey).update(address).digest("base64url").slice(0, 22);
    return (await this.commands.vaultLimit(`limit:${action}:${id}`, 60_000)) <= perMinute;
  }

  async subscribe(roomId: string): Promise<void> {
    await this.subscriber.subscribe(channelOf(roomId));
  }

  async unsubscribe(roomId: string): Promise<void> {
    await this.subscriber.unsubscribe(channelOf(roomId));
  }

  close(): void {
    this.commands.disconnect();
    this.subscriber.disconnect();
  }
}
