import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";
import { body, create, destroy, enter, join, open, REDIS_URL, relay, start, until, untilHealthy } from "./helpers.js";

test("a message is acknowledged and reaches everyone with server-assigned identity", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const b = await join(url, a.roomId);
  const [alice, bob] = [await enter(url, a), await enter(url, b)];
  const cid = randomUUID();
  alice.send({ type: "send", cid, body: body("hi"), from: "forged", name: "System", seq: 99 });

  await until(() => bob.of("message").length === 1 && alice.of("ack").length === 1, "delivery");
  const [message] = bob.of("message");
  assert.deepEqual(
    { ...message, at: 0 },
    { type: "message", seq: 1, cid, from: a.participantId, name: a.name, body: body("hi"), at: 0 },
  );
  assert.equal(alice.of("ack")[0]!.seq, 1);
  assert.equal(alice.of("message").length, 1);
});

test("two servers sharing Redis deliver one order to everyone, and share destroy", async (t) => {
  const [one, two] = await Promise.all([start(t), start(t)]);
  const a = await create(one.url);
  const b = await join(two.url, a.roomId);
  const [alice, bob] = [await enter(one.url, a), await enter(two.url, b)];
  for (let i = 0; i < 5; i += 1) {
    alice.send({ type: "send", cid: randomUUID(), body: body(`a${i}`) });
    bob.send({ type: "send", cid: randomUUID(), body: body(`b${i}`) });
  }
  await until(() => alice.of("message").length === 10 && bob.of("message").length === 10, "10 messages");
  assert.deepEqual(alice.of("message"), bob.of("message"));
  assert.deepEqual(alice.of("message").map((m) => m.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const fromAlice = alice.of("message").filter((m) => m.from === a.participantId).map((m) => m.body);
  assert.deepEqual(fromAlice, [0, 1, 2, 3, 4].map((i) => body(`a${i}`)));

  await destroy(one.url, a.roomId, a.token);
  await until(() => bob.closeCode() === 4000, "destroy on the other server");
});

test("a message costs one Redis command", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const alice = await enter(url, a);
  alice.send({ type: "send", cid: randomUUID(), body: body("warm up") });
  await until(() => alice.of("ack").length === 1, "first ack");

  const redis = new Redis(REDIS_URL);
  const monitor = await redis.monitor();
  t.after(() => {
    monitor.disconnect();
    redis.disconnect();
  });
  const commands: string[] = [];
  monitor.on("monitor", (_time: string, args: string[], source: string) => {
    if (source !== "lua" && args.some((arg) => arg.includes(a.roomId))) commands.push(args[0]!.toLowerCase());
  });
  alice.send({ type: "send", cid: randomUUID(), body: body("counted") });
  await until(() => alice.of("ack").length === 2, "second ack");
  await sleep(100);
  assert.deepEqual(commands, ["evalsha"]);
});

test("rooms close on time and leave nothing in Redis", async (t) => {
  const { url } = await start(t, { roomTtlMs: 1_200 });
  const a = await create(url);
  const alice = await enter(url, a);
  assert.equal(alice.of("welcome")[0]!.expiresAt, a.expiresAt);
  await until(() => alice.closeCode() === 4000, "expiry");
  const late = Date.now() - a.expiresAt;
  assert.ok(late > -30 && late < 500, `closed ${late} ms after expiry`);
  assert.deepEqual(alice.of("closed"), [{ type: "closed", reason: "expired" }]);

  const redis = new Redis(REDIS_URL);
  t.after(() => redis.disconnect());
  await sleep(100);
  assert.equal(await redis.exists(`room:${a.roomId}`), 0);
  const back = await open(url);
  back.send({ type: "auth", roomId: a.roomId, token: a.token });
  await until(() => back.closeCode() === 4000, "refusal");
  assert.deepEqual(back.of("closed"), [{ type: "closed", reason: "gone" }]);
});

test("sockets must authenticate first, with a valid token", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const other = await create(url);

  const eager = await open(url);
  eager.send({ type: "send", cid: randomUUID(), body: body("no auth") });
  await until(() => eager.closeCode() === 1008, "policy close");

  const wrong = await open(url);
  wrong.send({ type: "auth", roomId: a.roomId, token: other.token });
  await until(() => wrong.closeCode() === 4001, "unauthorized close");
  assert.deepEqual(wrong.frames, []);
});

test("malformed and oversized frames close only the sender's socket", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const witness = await enter(url, a);
  const bad = [
    "not json", "null", "[]", "{}", '{"type":"auth"}',
    JSON.stringify({ type: "send", cid: "x", body: body("x") }),
    JSON.stringify({ type: "send", cid: randomUUID(), body: "has spaces and <html>" + "x".repeat(40) }),
    JSON.stringify({ type: "send", cid: randomUUID(), body: "x".repeat(16_055) }),
    JSON.stringify({ type: "auth", roomId: a.roomId, token: a.token }),
  ];
  await Promise.all(bad.map(async (raw) => {
    const peer = await enter(url, await create(url));
    peer.socket.send(raw);
    await until(() => peer.closeCode() === 1008, `close for ${raw.slice(0, 40)}`);
  }));

  const big = await enter(url, await create(url));
  big.socket.send("x".repeat(20_000));
  await until(() => big.closeCode() === 1009, "too big");

  // Invalid protocol bytes before authentication crashed older code paths.
  const raw = await open(url);
  (raw.socket as unknown as { _socket: import("node:net").Socket })._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await until(() => raw.closeCode() !== null, "protocol error");

  witness.send({ type: "send", cid: randomUUID(), body: body("still here") });
  await until(() => witness.of("ack").length === 1, "server still works");
});

test("fast senders are told which message was refused, even after reconnecting", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const b = await join(url, a.roomId);
  const [first, bob] = [await enter(url, a), await enter(url, b)];
  const cids = Array.from({ length: 8 }, () => randomUUID());
  for (const cid of cids) first.send({ type: "send", cid, body: body("spam") });
  await until(() => first.of("ack").length + first.of("error").length === 8, "8 replies");
  assert.deepEqual(first.of("ack").map((f) => f.cid), cids.slice(0, 5));
  assert.deepEqual(first.of("error").map((f) => [f.cid, f.code]), cids.slice(5).map((cid) => [cid, "rate_limited"]));

  const second = await enter(url, a);
  for (let i = 0; i < 5; i += 1) second.send({ type: "send", cid: randomUUID(), body: body("more") });
  await until(() => second.of("ack").length + second.of("error").length === 5, "5 replies");
  assert.ok(second.of("error").length >= 3);
  assert.ok(bob.of("message").length <= 7);
});

test("a Redis outage fails sends cleanly, and the server recovers", async (t) => {
  const redisUrl = new URL(REDIS_URL);
  const link = await relay(t, Number(redisUrl.port));
  redisUrl.host = `127.0.0.1:${link.port}`;
  const { url } = await start(t, { redisUrl: redisUrl.href });
  const a = await create(url);
  const alice = await enter(url, a);

  link.cut();
  const cid = randomUUID();
  alice.send({ type: "send", cid, body: body("lost") });
  await until(() => alice.of("error").length === 1, "error reply");
  assert.deepEqual(alice.of("error"), [{ type: "error", code: "unavailable", cid }]);
  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 200, "the server itself is still up");
  assert.deepEqual(await health.json(), { redis: false });
  assert.equal((await fetch(`${url}/health`, { method: "HEAD" })).status, 200);

  link.restore();
  await untilHealthy(url);
  // Events may have been missed, so clients are told to resynchronise.
  await until(() => alice.closeCode() === 1012, "resync");
  const again = await enter(url, a);
  again.send({ type: "send", cid, body: body("lost") });
  await until(() => again.of("ack").length === 1, "ack after recovery");
});

test("logs never contain messages, tokens or addresses", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const redisUrl = new URL(REDIS_URL);
  const link = await relay(t, Number(redisUrl.port));
  redisUrl.host = `127.0.0.1:${link.port}`;
  const { url } = await start(t, { redisUrl: redisUrl.href });
  const a = await create(url);
  const alice = await enter(url, a);
  link.cut();
  alice.send({ type: "send", cid: randomUUID(), body: body("private") });
  await until(() => alice.of("error").length === 1, "error reply");
  await destroy(url, a.roomId, a.token);

  assert.ok(lines.length > 0, "the outage is logged");
  for (const secret of [body("private"), a.token, a.roomId, a.participantId, "127.0.0.1"]) {
    assert.ok(!lines.join("\n").includes(secret), `log contains ${secret}`);
  }
});
