import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import { ChatClient } from "../../lib/chat-client";
import { generateKey } from "../../lib/crypto";
import { loadConfig, type Config } from "../src/config.js";
import { MAX_MEDIA_BYTES, sniffMedia } from "../src/media.js";
import type { Session } from "../src/protocol.js";
import { create, enter, join, newAddress, ORIGIN, type Peer, post, REDIS_URL, start, until } from "./helpers.js";

// Random joins would mix with other test files' rooms, so these use their own database.
const redisUrl = Object.assign(new URL(REDIS_URL), { pathname: "/14" }).href;

const photo = (size = 40_000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), randomBytes(size - 3)]);
const voice = () => Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("....webm....A_OPUS...."), randomBytes(20_000),
]);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

async function openRoom(t: TestContext, count: number, overrides: Partial<Config> = {}) {
  const { url } = await start(t, { redisUrl, ...overrides });
  const redis = new Redis(redisUrl);
  t.after(() => redis.disconnect());
  await redis.del("open"); // Earlier tests' rooms.
  const people = [];
  for (let i = 0; i < count; i += 1) {
    const address = newAddress();
    const session = (await (await post(url, "/api/rooms/random/join", { "X-Forwarded-For": address })).json()) as Session;
    people.push({ address, session, peer: await enter(url, session) });
  }
  assert.equal(new Set(people.map(({ session }) => session.roomId)).size, 1);
  return { url, redis, people };
}

/** Uploads as a browser does, and returns the server's verdict. */
async function upload(peer: Peer, bytes: Buffer, seconds = 0): Promise<string> {
  const cid = randomUUID();
  const reply = () => peer.of("error").find((f) => f.cid === cid)?.code ?? (peer.of("ack").some((f) => f.cid === cid) ? "ok" : null);
  peer.send({ type: "media", cid, size: bytes.length, seconds });
  await until(() => reply() !== null || peer.of("ready").some((f) => f.cid === cid), "ready");
  if (reply()) return reply()!;
  for (let at = 0; at < bytes.length; at += 16_384) peer.socket.send(bytes.subarray(at, at + 16_384));
  await until(() => reply() !== null, "verdict");
  return reply()!;
}

function client(t: TestContext, url: string, session: Session, key: CryptoKey | null) {
  const chat = new ChatClient({
    apiUrl: url, wsUrl: url.replace("http", "ws"), roomId: session.roomId, key,
    sessions: { load: () => ({ ...session, name: session.name || "ghost_0001" }), save: () => {}, clear: () => {} },
    openSocket: (target) => {
      const socket = new WebSocket(target, { headers: { Origin: ORIGIN, "X-Forwarded-For": newAddress() } });
      socket.on("error", () => {});
      return socket as never;
    },
  });
  chat.start();
  t.after(() => chat.stop());
  return { chat, media: () => chat.getState().messages.filter((m) => m.kind === "chat"), online: () => until(() => chat.getState().phase === "online", "online") };
}

test("only photos and voice notes are recognised, from their bytes", () => {
  assert.equal(sniffMedia(photo())?.type, "image/jpeg");
  assert.equal(sniffMedia(voice())?.type, "audio/webm");
  assert.equal(sniffMedia(Buffer.from("\0\0\0\x18ftypisom....hdlr....soun"))?.type, "audio/mp4");
  for (const bad of [
    svg, Buffer.from("<!doctype html><script>"), Buffer.alloc(0), Buffer.from("GIF89a"), Buffer.from("\x89PNG\r\n"),
    Buffer.from("\0\0\0\x18ftypheic....pict"), Buffer.from("\0\0\0\x18ftypisom....soun....vide"),
    Buffer.concat([voice(), Buffer.from("V_VP9")]),
  ]) assert.equal(sniffMedia(bad), null);
});

test("a photo reaches everyone else, intact, and never touches Redis", async (t) => {
  const { people: [a, b], redis } = await openRoom(t, 2);
  const received = b!.peer.binary;
  const monitor = await redis.monitor();
  t.after(() => monitor.disconnect());
  let largest = 0;
  monitor.on("monitor", (_time: string, args: string[]) => {
    if (args.some((arg) => arg.includes(a!.session.roomId))) largest = Math.max(largest, args.join("").length);
  });
  const bytes = photo(MAX_MEDIA_BYTES);
  assert.equal(await upload(a!.peer, bytes), "ok");
  await until(() => received.length === 1, "delivery");
  assert.ok(received[0]!.equals(bytes));
  assert.equal(b!.peer.of("media")[0]!.from, a!.session.participantId);
  assert.equal(a!.peer.of("media").length, 0);
  await sleep(50);
  assert.ok(largest > 0 && largest < 5_000, `largest Redis command: ${largest} bytes`);
});

test("oversized, undeclared and wrong-type media is refused", async (t) => {
  const { url, people: [a, b] } = await openRoom(t, 2);
  const received = b!.peer.binary;
  assert.equal(await upload(a!.peer, svg), "media_type");

  const again = () => enter(url, a!.session);
  for (const start of [
    { size: MAX_MEDIA_BYTES + 1, seconds: 0 }, { size: 0, seconds: 0 }, { size: 1.5, seconds: 0 }, { size: 10, seconds: 61 },
  ]) {
    const peer = await again();
    peer.send({ type: "media", cid: randomUUID(), ...start });
    await until(() => peer.closeCode() === 1008, `refusal of ${JSON.stringify(start)}`);
  }
  const eager = await again();
  eager.socket.send(photo(100));
  await until(() => eager.closeCode() === 1008, "bytes that were never announced");

  const greedy = await again();
  greedy.send({ type: "media", cid: randomUUID(), size: 100, seconds: 0 });
  await until(() => greedy.of("ready").length === 1, "ready");
  greedy.socket.send(photo(101));
  await until(() => greedy.closeCode() === 1008, "more bytes than announced");
  assert.equal(received.length, 0);
});

test("private rooms refuse readable media", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const b = await join(url, a.roomId);
  const [alice, bob] = [await enter(url, a), await enter(url, b)];
  const received = bob.binary;
  assert.equal(await upload(alice, photo()), "media_type");
  assert.equal(await upload(alice, randomBytes(40_000)), "ok");
  await until(() => received.length === 1, "delivery");
});

test("open rooms allow 3 photos and 5 voice notes each, and fast senders wait", async (t) => {
  const { url, redis, people: [a] } = await openRoom(t, 2);
  for (let i = 0; i < 3; i += 1) assert.equal(await upload(a!.peer, photo()), "ok");
  assert.equal(await upload(a!.peer, photo()), "rate_limited");

  // A second server has fresh rate limits, but the totals are in Redis.
  const second = await start(t, { redisUrl });
  assert.notEqual(second.url, url);
  const elsewhere = await enter(second.url, a!.session);
  assert.equal(await upload(elsewhere, photo()), "media_limit");
  assert.equal(await upload(elsewhere, voice(), 5), "ok");
  await redis.hset(`room:${a!.session.roomId}`, `m:${a!.session.participantId}:voice`, 5);
  assert.equal(await upload(elsewhere, voice(), 5), "media_limit");
});

test("two different reports remove the sender and hide their media; one person can't do it alone", async (t) => {
  const { url, people: [a, b, c, d] } = await openRoom(t, 4);
  const target = a!.session.participantId;
  const report = (peer: Peer, who = target) => peer.send({ type: "report", target: who });

  report(b!.peer, d!.session.participantId);
  report(c!.peer, d!.session.participantId); // Never sent media, so reports don't count.
  assert.equal(await upload(a!.peer, photo()), "ok");
  report(a!.peer);
  report(b!.peer);
  report(b!.peer);
  await sleep(150);
  assert.deepEqual([a!.peer.closeCode(), d!.peer.closeCode()], [null, null]);

  report(c!.peer);
  await until(() => a!.peer.closeCode() === 4000, "removal");
  for (const { peer } of [b!, c!, d!]) {
    await until(() => peer.of("removed").length === 1, "hide");
    assert.deepEqual(peer.of("removed"), [{ type: "removed", from: target }]);
    await until(() => peer.of("room").at(-1)!.people.length === 3, "freed seat");
  }
  const back = await post(url, "/api/rooms/random/join", { "X-Forwarded-For": a!.address });
  assert.notEqual(((await back.json()) as Session).roomId, a!.session.roomId, "not seated here again");
});

test("reports still work on someone who sent media and left", async (t) => {
  const { redis, people: [a, b, c] } = await openRoom(t, 3);
  assert.equal(await upload(a!.peer, photo()), "ok");
  // Stands in for the 30 seconds a seat is kept.
  a!.peer.socket.close();
  await sleep(100);
  const key = `room:${a!.session.roomId}`;
  for (const [field, value] of Object.entries(await redis.hgetall(key))) {
    if (field.startsWith("t:") && value.startsWith(a!.session.participantId)) await redis.hdel(key, field);
  }
  await redis.hincrby(key, "members", -1);
  for (const { peer } of [b!, c!]) peer.send({ type: "report", target: a!.session.participantId });
  await until(() => b!.peer.of("removed").length === 1, "hide");
  assert.equal(await redis.hget(key, "members"), "2", "no one else loses a seat");
});

test("MEDIA_IN_OPEN_ROOMS=false blocks open rooms only, and tells the browser", async (t) => {
  const env = { REDIS_URL, ALLOWED_ORIGINS: ORIGIN };
  assert.equal(loadConfig(env).mediaInOpenRooms, true);
  assert.equal(loadConfig({ ...env, MEDIA_IN_OPEN_ROOMS: "false" }).mediaInOpenRooms, false);
  assert.throws(() => loadConfig({ ...env, MEDIA_IN_OPEN_ROOMS: "off" }), /true or false/);

  const { url, people: [a] } = await openRoom(t, 1, { mediaInOpenRooms: false });
  assert.equal(a!.peer.of("welcome")[0]!.media, false);
  assert.equal(await upload(a!.peer, photo()), "media_off");
  const alice = await enter(url, await create(url));
  assert.equal(alice.of("welcome")[0]!.media, true);
  assert.equal(await upload(alice, randomBytes(500)), "ok");
});

test("the server never receives readable media from private rooms", async (t) => {
  const { url } = await start(t);
  const send = t.mock.method(WebSocket.prototype, "send");
  const key = await generateKey();
  const session = await create(url);
  const [a, b] = [client(t, url, session, key), client(t, url, await join(url, session.roomId), key)];
  await Promise.all([a.online(), b.online()]);
  const bytes = voice();
  assert.ok(a.chat.sendMedia(new Uint8Array(bytes), 42));
  a.chat.send("text in between");
  await until(() => b.media().length === 2 && a.media().every((m) => m.status === "sent"), "delivery");

  const got = b.media().find((m) => m.media)!;
  assert.deepEqual([got.media!.kind, got.media!.seconds, got.sender], ["voice", 42, "ghost_0001"]);
  const blob = await (await fetch(got.media!.url)).blob();
  assert.equal(blob.type, "audio/webm");
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));

  const frames = send.mock.calls.map((call) => call.arguments[0] as string | Uint8Array);
  const everything = Buffer.concat(frames.map((frame) => Buffer.from(frame as Uint8Array)));
  assert.ok(everything.length > bytes.length);
  for (const secret of [bytes.subarray(0, 40), bytes.subarray(9_000, 9_040), "webm", "A_OPUS", "ghost_0001", '"seconds":42', '"voice"']) {
    assert.ok(!everything.includes(secret), `sent ${String(secret).slice(0, 20)}`);
  }

  const { url: blobUrl } = got.media!;
  b.chat.stop();
  await assert.rejects(fetch(blobUrl), "the blob is freed when the room closes");
});

test("a receiver refuses a disallowed type hidden inside encryption, and failed media can be retried", async (t) => {
  const { url } = await start(t);
  const key = await generateKey();
  const session = await create(url);
  const [a, b] = [client(t, url, session, key), client(t, url, await join(url, session.roomId), key)];
  await Promise.all([a.online(), b.online()]);
  assert.equal(a.chat.sendMedia(new Uint8Array(svg), 0), false, "our own app won't send it");
  // A modified app would skip that check.
  const { encryptBytes } = await import("../../lib/crypto");
  const evil = await enter(url, session);
  assert.equal(await upload(evil, Buffer.from(await encryptBytes(key, new Uint8Array(Buffer.concat([Buffer.from("x\n0\n"), svg]))))), "ok");
  await until(() => b.media().length === 1, "delivery");
  assert.equal(b.media()[0]!.media, undefined);
  assert.match(b.media()[0]!.body, /couldn't be opened/);

  (a.chat as unknown as { socket: WebSocket }).socket.close();
  await until(() => a.chat.getState().phase === "reconnecting", "drop");
  a.chat.sendMedia(new Uint8Array(photo()), 0);
  const mine = () => a.media().find((m) => m.mine && m.media)!;
  assert.equal(mine().status, "failed");
  await a.online();
  a.chat.resend(mine().key);
  await until(() => mine().status === "sent" && b.media().some((m) => m.media?.kind === "photo"), "retry");
});
