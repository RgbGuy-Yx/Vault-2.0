import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Redis, type RedisOptions, type Result } from "ioredis";
import { log } from "./log.js";
import type { MediaKind } from "./media.js";
import { randomName } from "./names.js";
import type { ChatFrame, RemovedFrame, RoomFrame, Session } from "./protocol.js";

/*
 * A room is one Redis hash, so it lives and dies as a unit:
 *   exp            when the room closes (ms)
 *   seq            sequence number of the latest message
 *   members        how many seats are taken
 *   t:<tokenHash>  a seat: "<participantId>|<name>|<addressHash>"
 * and in open rooms, which are also listed in OPEN while they have a free seat:
 *   open           1
 *   rev            version of the people and votes
 *   u:<name>       marks a name as taken
 *   c:<id>         the participant's latest connection
 *   v:<target>:<id>  a vote
 *   b:<addressHash>  kicked, so not seated here again
 *   m:<id>         sent media: their addressHash, so they can be blocked after leaving
 *   m:<id>:<kind>  how many photos or voice notes they sent
 *   r:<target>:<id>  a report
 * Messages are never stored. They are only published to the room's channel.
 * Photos and voice notes never reach Redis at all.
 */
const PRIVATE_SEATS = 2;
const OPEN_SEATS = 5;
const OPEN_MIN_LEFT_MS = 3 * 60 * 1000;
const MEDIA_LIMITS: Record<MediaKind, number> = { photo: 3, voice: 5 };
const REPORTS_TO_REMOVE = 2;
const OPEN = "open";
const CLOSED = "closed";

const SEAT_LIB = `
local function parse(seat) return string.match(seat, '^(.-)|(.-)|(.*)$') end
local function read(key)
  local people, votes, all = {}, {}, redis.call('HGETALL', key)
  for i = 1, #all, 2 do
    local target = string.match(all[i], '^v:([^:]+):')
    if target then votes[target] = (votes[target] or 0) + 1 end
    if string.sub(all[i], 1, 2) == 't:' then
      local id, name = parse(all[i + 1])
      people[#people + 1] = {id = id, name = name}
    end
  end
  return people, votes
end
local function announce(key, channel)
  local people, votes = read(key)
  local rev = redis.call('HINCRBY', key, 'rev', 1)
  redis.call('PUBLISH', channel, 'room|' .. cjson.encode({rev = rev, people = people, votes = votes}))
  return rev
end
local function vacate(key, channel, id)
  local roomId = string.sub(key, 6)
  for _, field in ipairs(redis.call('HKEYS', key)) do
    if string.sub(field, 1, 2) == 't:' then
      local seat, name = parse(redis.call('HGET', key, field))
      if seat == id then redis.call('HDEL', key, field, 'u:' .. name) end
    elseif not string.find(field, '^[bmr]:') and string.find(field, id, 1, true) then
      redis.call('HDEL', key, field)
    end
  end
  if redis.call('HINCRBY', key, 'members', -1) == 0 then
    redis.call('DEL', key)
    redis.call('ZREM', '${OPEN}', roomId)
  else
    redis.call('ZADD', '${OPEN}', redis.call('HGET', key, 'exp'), roomId)
    announce(key, channel)
  end
end
`;

const SCRIPTS = {
  vaultCreate: {
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'exp', ARGV[1], 'seq', 0, 'members', 1, 't:' .. ARGV[2], ARGV[3] .. '||')
redis.call('PEXPIREAT', KEYS[1], ARGV[1])
return 1`,
  },
  // The only way to take a seat. With a room ID: that private room. Without: a
  // random open room, or the new one described by the arguments.
  vaultSeat: {
    numberOfKeys: 1,
    lua: `
local now, wanted, token, id, address, newId, newExp, seed = unpack(ARGV)
local function take(roomId)
  local key = 'room:' .. roomId
  local room = redis.call('HMGET', key, 'exp', 'members', 'open')
  if not room[1] or (room[3] and wanted ~= '') then return {'gone'} end
  local limit, name = ${PRIVATE_SEATS}, ''
  if room[3] then limit = ${OPEN_SEATS} end
  if tonumber(room[2]) >= limit then return {'full'} end
  if room[3] then
    if redis.call('HEXISTS', key, 'b:' .. address) == 1 then return {'kicked'} end
    for i = 9, #ARGV do
      if redis.call('HSETNX', key, 'u:' .. ARGV[i], 1) == 1 then name = ARGV[i] break end
    end
    if name == '' then return {'full'} end
  end
  redis.call('HSET', key, 't:' .. token, id .. '|' .. name .. '|' .. address)
  if redis.call('HINCRBY', key, 'members', 1) == limit then redis.call('ZREM', KEYS[1], roomId) end
  return {'ok', room[1], roomId, name}
end
if wanted ~= '' then return take(wanted) end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local rooms = redis.call('ZRANGEBYSCORE', KEYS[1], now + ${OPEN_MIN_LEFT_MS}, '+inf')
for i = 1, #rooms do
  local seat = take(rooms[(seed + i) % #rooms + 1])
  if seat[1] == 'ok' then return seat end
end
if redis.call('EXISTS', 'room:' .. newId) == 1 then return {'full'} end
redis.call('HSET', 'room:' .. newId, 'exp', newExp, 'seq', 0, 'members', 0, 'open', 1)
redis.call('PEXPIREAT', 'room:' .. newId, newExp)
redis.call('ZADD', KEYS[1], newExp, newId)
redis.call('PEXPIREAT', KEYS[1], newExp)
return take(newId)`,
  },
  // Announcing here gives the new socket the current people and votes.
  vaultEnter: {
    numberOfKeys: 1,
    lua: `${SEAT_LIB}
local room = redis.call('HMGET', KEYS[1], 'exp', 'seq', 't:' .. ARGV[1], 'open')
if not room[1] then return {'gone'} end
if not room[3] then return {'denied'} end
redis.call('HSET', KEYS[1], 'c:' .. parse(room[3]), ARGV[2])
return {'ok', room[1], room[2], room[3], room[4] or '', tostring(announce(KEYS[1], ARGV[3]))}`,
  },
  // Frees an open-room seat unless a newer connection has used it.
  vaultLeave: {
    numberOfKeys: 1,
    lua: `${SEAT_LIB}
local seat = redis.call('HGET', KEYS[1], 't:' .. ARGV[1])
if not seat then return 0 end
local id = parse(seat)
if (redis.call('HGET', KEYS[1], 'c:' .. id) or '') ~= ARGV[2] then return 0 end
vacate(KEYS[1], ARGV[3], id)
return 1`,
  },
  // More than half of the people in the room must agree.
  vaultVote: {
    numberOfKeys: 1,
    lua: `${SEAT_LIB}
local room = redis.call('HMGET', KEYS[1], 'open', 't:' .. ARGV[1])
if not room[1] or not room[2] then return 0 end
local me, target, address = parse(room[2]), ARGV[2], nil
if target ~= 'room' then
  for _, seat in ipairs(redis.call('HVALS', KEYS[1])) do
    local id, _, from = parse(seat)
    if id == target and id ~= me then address = from end
  end
  if not address then return 0 end
end
redis.call('HSET', KEYS[1], 'v:' .. target .. ':' .. me, 1)
local people, votes = read(KEYS[1])
if votes[target] * 2 <= #people then
  announce(KEYS[1], ARGV[3])
elseif target == 'room' then
  redis.call('DEL', KEYS[1])
  redis.call('ZREM', '${OPEN}', string.sub(KEYS[1], 6))
  redis.call('PUBLISH', ARGV[3], '${CLOSED}')
else
  redis.call('HSET', KEYS[1], 'b:' .. address, 1)
  vacate(KEYS[1], ARGV[3], target)
end
return 1`,
  },
  // Numbers and publishes in one step, so every container sees the same order.
  vaultSend: {
    numberOfKeys: 1,
    lua: `
if redis.call('HEXISTS', KEYS[1], 't:' .. ARGV[3]) == 0 then return 0 end
local seq = redis.call('HINCRBY', KEYS[1], 'seq', 1)
redis.call('PUBLISH', ARGV[1], seq .. '|' .. ARGV[2])
return seq`,
  },
  // Numbers a photo or voice note. In open rooms, also counts it against the sender's limit.
  vaultMedia: {
    numberOfKeys: 1,
    lua: `${SEAT_LIB}
local seat = redis.call('HGET', KEYS[1], 't:' .. ARGV[1])
if not seat then return 0 end
if ARGV[2] ~= '' then
  local id, _, address = parse(seat)
  redis.call('HSET', KEYS[1], 'm:' .. id, address)
  if redis.call('HINCRBY', KEYS[1], 'm:' .. id .. ':' .. ARGV[2], 1) > tonumber(ARGV[3]) then return -1 end
end
return redis.call('HINCRBY', KEYS[1], 'seq', 1)`,
  },
  // Works on people who sent media, even after they leave.
  vaultReport: {
    numberOfKeys: 1,
    lua: `${SEAT_LIB}
local seat, target = redis.call('HGET', KEYS[1], 't:' .. ARGV[1]), ARGV[2]
local address = redis.call('HGET', KEYS[1], 'm:' .. target)
if not seat or not address then return 0 end
local me, prefix, reports, seated = parse(seat), 'r:' .. target .. ':', 0, false
if me == target or redis.call('HSETNX', KEYS[1], prefix .. me, 1) == 0 then return 0 end
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  if string.sub(all[i], 1, #prefix) == prefix then reports = reports + 1 end
  if string.sub(all[i], 1, 2) == 't:' and parse(all[i + 1]) == target then seated = true end
end
if reports ~= ${REPORTS_TO_REMOVE} then return 1 end
redis.call('HSET', KEYS[1], 'b:' .. address, 1)
redis.call('PUBLISH', ARGV[3], 'removed|' .. cjson.encode({from = target}))
if seated then vacate(KEYS[1], ARGV[3], target) end
return 1`,
  },
  vaultDestroy: {
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'gone' end
if redis.call('HEXISTS', KEYS[1], 't:' .. ARGV[1]) == 0 or redis.call('HEXISTS', KEYS[1], 'open') == 1 then return 'denied' end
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
    vaultSeat(key: string, ...args: (string | number)[]): Result<string[], Context>;
    vaultEnter(key: string, tokenHash: string, connectionId: string, channel: string): Result<string[], Context>;
    vaultLeave(key: string, tokenHash: string, connectionId: string, channel: string): Result<number, Context>;
    vaultVote(key: string, tokenHash: string, target: string, channel: string): Result<number, Context>;
    vaultSend(key: string, channel: string, message: string, tokenHash: string): Result<number, Context>;
    vaultMedia(key: string, tokenHash: string, kind: string, limit: number): Result<number, Context>;
    vaultReport(key: string, tokenHash: string, target: string, channel: string): Result<number, Context>;
    vaultDestroy(key: string, tokenHash: string, channel: string): Result<string, Context>;
    vaultLimit(key: string, windowMs: number): Result<number, Context>;
  }
}

export type Member = { participantId: string; name: string; tokenHash: string; open: boolean };
export type Access =
  | { status: "ok"; member: Member; expiresAt: number; seq: number; rev: number }
  | { status: "gone" | "denied" };

export type ChannelEvent =
  | { type: "message"; frame: ChatFrame | RoomFrame | RemovedFrame }
  | { type: "destroyed" };

const roomKey = (roomId: string) => `room:${roomId}`;
const channelOf = (roomId: string) => `events:${roomId}`;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("base64url");

export class Store {
  private readonly commands: Redis;
  private readonly subscriber: Redis;
  private readonly addressKey: string;
  private subscriberWasReady = false;

  /** Called for every message, change of people or votes, or destroy in a subscribed room. */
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
      const kind = payload.slice(0, split);
      const data = JSON.parse(payload.slice(split + 1));
      const frame = kind === "room" || kind === "removed" ? { type: kind, ...data } : { type: "message", seq: Number(kind), ...data };
      this.onEvent(roomId, { type: "message", frame: frame as ChatFrame | RoomFrame | RemovedFrame });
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
      const expiresAt = now + ttlMs;
      const created = await this.commands.vaultCreate(
        roomKey(roomId), expiresAt, hashToken(token), participantId,
      );
      if (created === 1) return { roomId, participantId, token, name: "", open: false, expiresAt, now };
    }
    throw new Error("No free room ID");
  }

  /** Joins a private room by ID, or a random open room when `wanted` is null. */
  async joinRoom(wanted: string | null, address: string, ttlMs: number): Promise<Session | "gone" | "full"> {
    const token = randomBytes(32).toString("base64url");
    const participantId = randomUUID();
    const now = Date.now();
    const [status, expiresAt, roomId, name] = await this.commands.vaultSeat(
      OPEN, now, wanted ?? "", hashToken(token), participantId, wanted ? "" : this.hashAddress(address),
      randomBytes(6).toString("base64url"), now + ttlMs, randomInt(2 ** 31),
      ...Array.from({ length: 5 }, randomName),
    );
    if (status === "full") return "full";
    if (status !== "ok" || !roomId || Number(expiresAt) <= now) return "gone";
    return { roomId, participantId, token, name: name ?? "", open: !wanted, expiresAt: Number(expiresAt), now };
  }

  async authenticate(roomId: string, token: string, connectionId: string): Promise<Access> {
    const tokenHash = hashToken(token);
    const [status, exp, seq, seat = "", open, rev] = await this.commands.vaultEnter(
      roomKey(roomId), tokenHash, connectionId, channelOf(roomId),
    );
    if (status === "denied") return { status };
    if (status !== "ok" || Number(exp) <= Date.now()) return { status: "gone" };
    const [participantId = "", name = ""] = seat.split("|");
    return {
      status: "ok",
      member: { participantId, name, tokenHash, open: open === "1" },
      expiresAt: Number(exp),
      seq: Number(seq),
      rev: Number(rev),
    };
  }

  /** One Redis command. Returns the sequence number, or null if the room or the sender's seat is gone. */
  async publish(roomId: string, tokenHash: string, message: Omit<ChatFrame, "type" | "seq">): Promise<number | null> {
    const seq = await this.commands.vaultSend(roomKey(roomId), channelOf(roomId), JSON.stringify(message), tokenHash);
    return seq === 0 ? null : seq;
  }

  /** The sequence number for a photo or voice note. `kind` is null in private rooms: the server can't tell. */
  async numberMedia(roomId: string, tokenHash: string, kind: MediaKind | null): Promise<number | "gone" | "limit"> {
    const seq = await this.commands.vaultMedia(roomKey(roomId), tokenHash, kind ?? "", kind ? MEDIA_LIMITS[kind] : 0);
    return seq === 0 ? "gone" : seq === -1 ? "limit" : seq;
  }

  async report(roomId: string, tokenHash: string, target: string): Promise<void> {
    await this.commands.vaultReport(roomKey(roomId), tokenHash, target, channelOf(roomId));
  }

  async vote(roomId: string, tokenHash: string, target: string): Promise<void> {
    await this.commands.vaultVote(roomKey(roomId), tokenHash, target, channelOf(roomId));
  }

  /** Frees the seat if `connectionId` is still its latest connection ("" if it never connected). */
  async leave(roomId: string, tokenHash: string, connectionId: string): Promise<void> {
    await this.commands.vaultLeave(roomKey(roomId), tokenHash, connectionId, channelOf(roomId));
  }

  async destroyRoom(roomId: string, token: string): Promise<"ok" | "gone" | "denied"> {
    const result = await this.commands.vaultDestroy(roomKey(roomId), hashToken(token), channelOf(roomId));
    return result as "ok" | "gone" | "denied";
  }

  /** Addresses are stored only as keyed hashes, for a minute or until the room closes. */
  private hashAddress(address: string): string {
    return createHmac("sha256", this.addressKey).update(address).digest("base64url").slice(0, 22);
  }

  async withinLimit(action: string, address: string, perMinute: number): Promise<boolean> {
    return (await this.commands.vaultLimit(`limit:${action}:${this.hashAddress(address)}`, 60_000)) <= perMinute;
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
