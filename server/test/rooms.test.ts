import assert from "node:assert/strict";
import { test } from "node:test";
import { Redis } from "ioredis";
import { loadConfig } from "../src/config.js";
import { create, destroy, enter, join, newAddress, open, ORIGIN, post, REDIS_URL, start, until } from "./helpers.js";

test("create returns a session and stores only the token's hash, with a TTL", async (t) => {
  const { url } = await start(t);
  const session = await create(url);
  assert.match(session.roomId, /^[\w-]{8}$/);
  assert.match(session.token, /^[\w-]{43}$/);
  assert.ok(Math.abs(session.expiresAt - session.now - 600_000) < 50);

  const redis = new Redis(REDIS_URL);
  t.after(() => redis.disconnect());
  const stored = JSON.stringify(await redis.hgetall(`room:${session.roomId}`));
  assert.ok(!stored.includes(session.token));
  const ttl = await redis.pttl(`room:${session.roomId}`);
  assert.ok(ttl > 590_000 && ttl <= 600_000);
});

test("join gives each participant their own identity and the same expiry", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const b = await join(url, a.roomId);
  assert.notEqual(a.participantId, b.participantId);
  assert.notEqual(a.token, b.token);
  assert.equal(a.name + b.name, "", "the server assigns no names in private rooms");
  assert.equal(a.expiresAt, b.expiresAt);
});

test("join rejects unknown and malformed rooms, and full ones", async (t) => {
  const { url } = await start(t);
  assert.equal((await post(url, "/api/rooms/AAAAAAAA/join")).status, 410);
  assert.equal((await post(url, "/api/rooms/bad/join")).status, 400);
  assert.equal((await post(url, "/api/rooms/AAAA%2FAAA/join")).status, 400);

  const { roomId } = await create(url);
  const statuses = await Promise.all(
    Array.from({ length: 52 }, async () => (await post(url, `/api/rooms/${roomId}/join`)).status),
  );
  assert.equal(statuses.filter((s) => s === 200).length, 1);
  assert.equal(statuses.filter((s) => s === 409).length, 51);
});

test("destroy needs a participant's token, deletes everything and tells everyone", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const b = await join(url, a.roomId);
  const outsider = await create(url);
  const peers = [await enter(url, a), await enter(url, b)];

  assert.equal((await post(url, `/api/rooms/${a.roomId}/destroy`)).status, 401);
  assert.equal((await destroy(url, a.roomId, outsider.token)).status, 401);
  assert.equal(peers[0]!.closeCode(), null);

  assert.equal((await destroy(url, a.roomId, b.token)).status, 204);
  for (const peer of peers) {
    await until(() => peer.closeCode() === 4000, "close");
    assert.deepEqual(peer.of("closed"), [{ type: "closed", reason: "destroyed" }]);
  }
  const redis = new Redis(REDIS_URL);
  t.after(() => redis.disconnect());
  assert.deepEqual(await redis.keys(`*${a.roomId}*`), []);
  assert.equal((await post(url, `/api/rooms/${a.roomId}/join`)).status, 410);
  assert.equal((await destroy(url, a.roomId, a.token)).status, 410);
});

test("the old internal destroy hook is gone", async (t) => {
  const { url } = await start(t);
  const a = await create(url);
  const peer = await enter(url, a);
  const res = await post(url, "/api/ws/internal/destroy", {}, JSON.stringify({ roomId: a.roomId }));
  assert.equal(res.status, 404);
  assert.equal(peer.closeCode(), null);
});

test("only allowed origins can use the API or open sockets", async (t) => {
  const { url } = await start(t);
  for (const origin of ["https://evil.example", "null", `${ORIGIN}.evil.example`]) {
    const res = await post(url, "/api/rooms", { Origin: origin });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    await assert.rejects(open(url, { Origin: origin }), /403/);
  }
  const noOrigin = await fetch(`${url}/api/rooms`, { method: "POST" });
  assert.equal(noOrigin.status, 403);

  const preflight = await fetch(`${url}/api/rooms`, { method: "OPTIONS", headers: { Origin: ORIGIN } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
});

test("create, join and sockets are rate limited per address", async (t) => {
  const limits = { createPerMinute: 3, joinPerMinute: 4, socketsPerMinute: 2 };
  const { url } = await start(t, { limits });
  const from = { "X-Forwarded-For": `forged, ${newAddress()}` };
  const statuses = [];
  for (let i = 0; i < 4; i += 1) {
    // Changing the forged part must not reset the limit.
    const headers = { "X-Forwarded-For": from["X-Forwarded-For"].replace("forged", `forged${i}`) };
    statuses.push((await post(url, "/api/rooms", headers)).status);
  }
  assert.deepEqual(statuses, [201, 201, 201, 429]);

  const joins = [];
  for (let i = 0; i < 5; i += 1) joins.push((await post(url, "/api/rooms/AAAAAAAA/join", from)).status);
  assert.deepEqual(joins, [410, 410, 410, 410, 429]);

  await open(url, from);
  await open(url, from);
  await assert.rejects(open(url, from), /429/);
  assert.equal((await post(url, "/api/rooms")).status, 201, "other visitors are unaffected");
});

test("large request bodies are refused", async (t) => {
  const { url } = await start(t);
  assert.equal((await post(url, "/api/rooms", {}, "x".repeat(2_000))).status, 413);
});

test("configuration refuses unsafe values without revealing them", () => {
  const good = { REDIS_URL: "rediss://default:hunter2@x.upstash.io:6379", ALLOWED_ORIGINS: "https://vault.example" };
  assert.equal(loadConfig(good).port, 4000);
  assert.equal(loadConfig({ ...good, PORT: "10000" }).port, 10000);
  const rest = { UPSTASH_REDIS_REST_URL: "https://x.upstash.io", UPSTASH_REDIS_REST_TOKEN: "hunter2" };
  assert.equal(loadConfig({ ...rest, ALLOWED_ORIGINS: good.ALLOWED_ORIGINS }).redisUrl, good.REDIS_URL);
  for (const [bad, message] of [
    [{ REDIS_URL: "redis://default:hunter2@x.upstash.io:6379" }, /rediss:/],
    [{ REDIS_URL: "" }, /REDIS_URL must be set/],
    [{ ALLOWED_ORIGINS: "*" }, /exact origins/],
    [{ ALLOWED_ORIGINS: "https://vault.example/" }, /exact origins/],
  ] as const) {
    assert.throws(() => loadConfig({ ...good, ...bad }), (error: Error) => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes("hunter2"));
      return true;
    });
  }
});
