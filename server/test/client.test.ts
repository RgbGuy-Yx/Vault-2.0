// Runs the browser's real client against a real server and Redis.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import { backoffDelay, ChatClient, type ChatMessage } from "../../lib/chat-client";
import { exportKey, generateKey } from "../../lib/crypto";
import { parseRoomLink } from "../../lib/room-link";
import { randomName } from "../src/names.js";
import type { Session } from "../src/protocol.js";
import { create, destroy, newAddress, ORIGIN, post, REDIS_URL, relay, start, until, untilHealthy } from "./helpers.js";

// Browsers add the Origin header themselves; Node needs it set.
const plainFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  if (!headers.has("Origin")) headers.set("Origin", ORIGIN);
  if (!headers.has("X-Forwarded-For")) headers.set("X-Forwarded-For", newAddress());
  return plainFetch(input, { ...init, headers });
};

// The browser names people in private rooms; see withName in lib/api.ts.
function connect(t: TestContext, url: string, roomId: string, key: CryptoKey, saved: Session | null = null) {
  const storage = { session: saved && { ...saved, name: saved.name || randomName() } };
  const client = new ChatClient({
    apiUrl: url,
    wsUrl: url.replace("http", "ws"),
    roomId,
    key,
    sessions: {
      load: () => storage.session,
      save: (session) => (storage.session = session),
      clear: () => (storage.session = null),
    },
    openSocket: (target) => {
      const socket = new WebSocket(target, { headers: { Origin: ORIGIN, "X-Forwarded-For": newAddress() } });
      // Unlike browsers, Node throws if nothing listens for errors.
      socket.on("error", () => {});
      return socket as never;
    },
  });
  client.start();
  t.after(() => client.stop());
  const chats = () => client.getState().messages.filter((m) => m.kind === "chat");
  return {
    client,
    storage,
    chats,
    texts: () => chats().map((m) => m.body),
    phase: () => client.getState().phase,
    online: () => until(() => client.getState().phase === "online", "online", 15_000),
  };
}
const sent = (messages: ChatMessage[]) => messages.every((m) => m.status === "sent");

test("two clients chat; each sees their own messages as theirs", async (t) => {
  const { url } = await start(t);
  const key = await generateKey();
  const session = await create(url);
  const a = connect(t, url, session.roomId, key, session);
  const b = connect(t, url, session.roomId, key);
  await Promise.all([a.online(), b.online()]);

  const long = "漢".repeat(4_000);
  a.client.send("one");
  a.client.send(long);
  await until(() => b.chats().length === 2 && sent(a.chats()), "delivery");
  b.client.send("three");
  await until(() => a.chats().length === 3 && sent(b.chats()), "reply");

  assert.deepEqual(a.texts(), ["one", long, "three"]);
  assert.deepEqual(b.texts(), a.texts());
  assert.deepEqual(a.chats().map((m) => m.mine), [true, true, false]);
  assert.deepEqual(b.chats().map((m) => m.mine), [false, false, true]);
  assert.equal(a.chats()[2]!.sender, b.client.getState().name);
});

test("a dropped connection reconnects as the same person and keeps the chat", async (t) => {
  const server = await start(t);
  const link = await relay(t, server.port);
  const url = `http://127.0.0.1:${link.port}`;
  const key = await generateKey();
  const session = await create(server.url);
  const a = connect(t, url, session.roomId, key, session);
  const b = connect(t, server.url, session.roomId, key);
  await Promise.all([a.online(), b.online()]);
  a.client.send("before");
  await until(() => b.chats().length === 1 && sent(a.chats()), "first message");

  link.cut();
  await until(() => a.phase() === "reconnecting", "reconnecting");
  assert.deepEqual(a.texts(), ["before"]);
  assert.equal(a.client.send("while offline"), false, "the draft stays in the input");
  b.client.send("missed");
  await sleep(1_500); // Long enough for several failed attempts.
  assert.equal(a.phase(), "reconnecting");

  link.restore();
  await a.online();
  assert.ok(a.client.getState().messages.some((m) => m.kind === "system" && /can't be recovered/.test(m.body)));
  a.client.send("after");
  await until(() => b.texts().at(-1) === "after", "message after reconnect");
  assert.deepEqual(a.texts(), ["before", "after"]);
  assert.equal(b.chats()[0]!.sender, b.chats().at(-1)!.sender);
});

test("an unconfirmed message is kept, and retrying never shows it twice", async (t) => {
  const server = await start(t);
  const link = await relay(t, server.port);
  const key = await generateKey();
  const session = await create(server.url);
  const a = connect(t, `http://127.0.0.1:${link.port}`, session.roomId, key, session);
  const b = connect(t, server.url, session.roomId, key);
  await Promise.all([a.online(), b.online()]);

  a.client.send("important");
  await until(() => b.chats().length === 1, "delivery");
  await until(() => sent(a.chats()), "ack");
  // Pretend the message arrived but its confirmation was lost.
  a.chats()[0]!.status = "failed";
  a.client.resend(a.chats()[0]!.key);
  await until(() => sent(a.chats()), "second ack");
  await sleep(100);
  assert.deepEqual(b.texts(), ["important"]);

  link.mute(true);
  a.client.send("into the void");
  await sleep(50);
  link.cut();
  await until(() => a.chats()[1]?.status === "failed", "failure");
  assert.equal(a.chats()[1]!.body, "into the void");
  assert.ok(a.chats()[1]!.error);
  link.mute(false);
  link.restore();
  await a.online();
  a.client.resend(a.chats()[1]!.key);
  await until(() => b.texts().at(-1) === "into the void" && sent(a.chats()), "retry");
  assert.deepEqual(b.texts(), ["important", "into the void"]);
});

test("server errors don't wipe the chat or end the session", async (t) => {
  const redisUrl = new URL(REDIS_URL);
  const link = await relay(t, Number(redisUrl.port));
  redisUrl.host = `127.0.0.1:${link.port}`;
  const { url } = await start(t, { redisUrl: redisUrl.href });
  const key = await generateKey();
  const session = await create(url);
  const a = connect(t, url, session.roomId, key, session);
  await a.online();
  a.client.send("keep me");
  await until(() => a.chats().length === 1 && sent(a.chats()), "ack");

  link.cut();
  a.client.send("fails");
  await until(() => a.chats()[1]?.status === "failed", "failure shown");
  await a.client.destroy();
  assert.notEqual(a.phase(), "closed", "a failed destroy leaves the chat usable");
  assert.match(a.client.getState().notice ?? "", /not destroyed/);

  // Joining during the outage gets a 503, and must keep trying.
  const late = connect(t, url, session.roomId, key);
  await sleep(600);
  assert.equal(late.phase(), "connecting");

  link.restore();
  await untilHealthy(url);
  await Promise.all([a.online(), late.online()]);
  assert.deepEqual(a.texts(), ["keep me", "fails"]);
  a.client.resend(a.chats()[1]!.key);
  await until(() => late.texts().includes("fails"), "retry");
});

test("the client stops only when the room is gone", async (t) => {
  const { url } = await start(t);
  const key = await generateKey();
  const session = await create(url);
  const a = connect(t, url, session.roomId, key, session);
  const b = connect(t, url, session.roomId, key);
  await Promise.all([a.online(), b.online()]);
  await b.client.destroy();
  await until(() => a.phase() === "closed", "closed");
  assert.equal(a.client.getState().closedReason, "destroyed");
  assert.equal(b.client.getState().closedReason, "destroyed");
  assert.equal(a.storage.session, null);

  const late = connect(t, url, session.roomId, key);
  await until(() => late.phase() === "closed", "late visitor refused");
  assert.equal(late.client.getState().closedReason, "gone");
});

test("a room destroyed while offline is discovered on reconnect", async (t) => {
  const server = await start(t);
  const link = await relay(t, server.port);
  const session = await create(server.url);
  const a = connect(t, `http://127.0.0.1:${link.port}`, session.roomId, await generateKey(), session);
  await a.online();
  link.cut();
  await destroy(server.url, session.roomId, session.token);
  link.restore();
  await until(() => a.phase() === "closed", "closed", 15_000);
  assert.equal(a.client.getState().closedReason, "gone");
});

test("the room expires on time even while offline", async (t) => {
  const server = await start(t, { roomTtlMs: 1_500 });
  const link = await relay(t, server.port);
  const session = await create(server.url);
  const a = connect(t, `http://127.0.0.1:${link.port}`, session.roomId, await generateKey(), session);
  await a.online();
  assert.ok(Math.abs(a.client.getState().expiresAt! - session.expiresAt) < 100);
  link.cut();
  await until(() => a.phase() === "closed", "expiry");
  assert.equal(a.client.getState().closedReason, "expired");
});

test("a third person can't enter a private room, and a refresh keeps your seat", async (t) => {
  const { url } = await start(t);
  const key = await generateKey();
  const session = await create(url);
  const a = connect(t, url, session.roomId, key, session);
  const b = connect(t, url, session.roomId, key);
  await Promise.all([a.online(), b.online()]);

  const third = connect(t, url, session.roomId, key);
  await until(() => third.phase() === "closed", "third person refused");
  assert.equal(third.client.getState().closedReason, "full");

  const seat = b.storage.session!;
  b.client.stop();
  const refreshed = connect(t, url, session.roomId, key, seat);
  await refreshed.online();
  assert.equal(refreshed.client.getState().name, seat.name);
  refreshed.client.send("still here");
  await until(() => a.texts().includes("still here"), "message after refresh");
});

test("the server never receives private message text, names or the key", async (t) => {
  const { url } = await start(t);
  const received: string[] = [];
  const send = t.mock.method(WebSocket.prototype, "send");
  const fetchWithOrigin = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string, init?: RequestInit) => {
    received.push(input, JSON.stringify(init));
    return fetchWithOrigin(input, init);
  });

  const key = await generateKey();
  const { roomId } = await create(url);
  const a = connect(t, url, roomId, key);
  await a.online();
  a.client.send("the secret text");
  await until(() => sent(a.chats()), "ack");
  const name = a.client.getState().name!;
  assert.match(name, /^[a-z]+_\d{4}$/);

  const everything = [...received, ...send.mock.calls.map((call) => String(call.arguments[0]))].join("\n");
  assert.ok(everything.includes(a.chats()[0]!.payload!), "the toggle shows what was really sent");
  for (const secret of ["the secret text", name, await exportKey(key)]) {
    assert.ok(!everything.includes(secret));
    // Unpadded base64 of the secret at each byte offset would mean encoding, not encryption.
    for (const pad of ["", "x", "xx"]) {
      const encoded = Buffer.from(pad + secret).toString("base64url").slice(4, -4);
      assert.ok(!everything.includes(encoded));
    }
  }
});

test("50 simultaneous joins to open rooms admit exactly 5 each", async (t) => {
  const { url } = await start(t);
  const redis = new Redis(REDIS_URL);
  t.after(() => redis.disconnect());
  await redis.del("open"); // Leftovers from an earlier run.

  const joins = await Promise.all(Array.from({ length: 50 }, () => post(url, "/api/rooms/random/join")));
  const sessions = (await Promise.all(joins.map((res) => res.json()))) as Session[];
  const seats = new Map<string, number>();
  for (const { roomId } of sessions) seats.set(roomId, (seats.get(roomId) ?? 0) + 1);
  assert.deepEqual([...seats.values()], Array(10).fill(5));
  assert.equal(await redis.hget(`room:${sessions[0]!.roomId}`, "members"), "5");
});

test("a rejected token joins again instead of giving up", async (t) => {
  const { url } = await start(t);
  const session = await create(url);
  const other = await create(url);
  const a = connect(t, url, session.roomId, await generateKey(), { ...session, token: other.token });
  await a.online();
  assert.notEqual(a.storage.session!.participantId, session.participantId);
});

test("backoff doubles, is capped and has jitter", () => {
  assert.deepEqual([0, 1, 2].map((n) => backoffDelay(n, 1)), [500, 1_000, 2_000]);
  assert.equal(backoffDelay(50, 1), 15_000);
  assert.equal(backoffDelay(50, 0), 7_500);
});

test("only complete room links are accepted", () => {
  const key = "k".repeat(43);
  assert.equal(parseRoomLink(` https://vault.example/room/abcd1234#${key} `), `/room/abcd1234#${key}`);
  for (const bad of ["", "abcd1234", "https://vault.example/room/abcd1234", `https://vault.example/x#${key}`]) {
    assert.equal(parseRoomLink(bad), null);
  }
});
