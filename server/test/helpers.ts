import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import { WebSocket } from "ws";
import { startServer } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import type { ServerFrame, Session } from "../src/protocol.js";

export const ORIGIN = "http://vault.test";
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15";

let nextAddress = 1;
/** A different visitor address each time, so tests don't share rate limits. */
export const newAddress = () => `10.${process.pid % 250}.${(nextAddress >> 8) & 255}.${nextAddress++ & 255}-${Date.now()}`;

export async function until(check: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(10);
  }
}

export async function start(t: TestContext, overrides: Partial<Config> = {}) {
  const config = loadConfig({ REDIS_URL, ALLOWED_ORIGINS: ORIGIN, API_HOST: "127.0.0.1", TRUST_PROXY_HOPS: "1" });
  const server = await startServer({ ...config, port: 0, ...overrides });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  await untilHealthy(url);
  return { ...server, url };
}

export async function untilHealthy(url: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (((await (await fetch(`${url}/health`)).json()) as { redis: boolean }).redis) return;
    await sleep(20);
  }
  throw new Error("Server is not healthy. Is Redis running? Try: npm run redis");
}

export function post(url: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return fetch(url + path, {
    method: "POST",
    headers: { Origin: ORIGIN, "X-Forwarded-For": newAddress(), ...headers },
    body,
  });
}

export const create = async (url: string) => (await (await post(url, "/api/rooms")).json()) as Session;
export const join = async (url: string, roomId: string) =>
  (await (await post(url, `/api/rooms/${roomId}/join`)).json()) as Session;
export const destroy = (url: string, roomId: string, token: string) =>
  post(url, `/api/rooms/${roomId}/destroy`, { Authorization: `Bearer ${token}` });

export type Peer = {
  socket: WebSocket;
  frames: ServerFrame[];
  /** Photos and voice notes received. */
  binary: Buffer[];
  closeCode: () => number | null;
  send: (frame: unknown) => void;
  of: <T extends ServerFrame["type"]>(type: T) => Extract<ServerFrame, { type: T }>[];
};

/** Opens a socket without authenticating. */
export async function open(url: string, headers: Record<string, string> = {}): Promise<Peer> {
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`, {
    headers: { Origin: ORIGIN, "X-Forwarded-For": newAddress(), ...headers },
  });
  const frames: ServerFrame[] = [];
  const binary: Buffer[] = [];
  let code: number | null = null;
  socket.on("message", (data, isBinary) => {
    if (isBinary) binary.push(data as Buffer);
    else frames.push(JSON.parse(String(data)) as ServerFrame);
  });
  socket.on("close", (closeCode) => (code = closeCode));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  return {
    socket,
    frames,
    binary,
    closeCode: () => code,
    send: (frame) => socket.send(JSON.stringify(frame)),
    of: (type) => frames.filter((f) => f.type === type) as never,
  };
}

/** Opens a socket and waits for the welcome. */
export async function enter(url: string, { roomId, token }: Session): Promise<Peer> {
  const peer = await open(url);
  peer.send({ type: "auth", roomId, token });
  await until(() => peer.of("welcome").length === 1, "welcome");
  return peer;
}

/** Stands in for ciphertext: the server only checks its shape. */
export const body = (label: string) => Buffer.from(label.padEnd(30, "-")).toString("base64url");

/** A TCP relay that can be cut, to simulate network or Redis outages. */
export async function relay(t: TestContext, targetPort: number) {
  const pairs = new Set<net.Socket>();
  let up = true;
  let silent = false;
  const server = net.createServer((client) => {
    if (!up) return void client.destroy();
    const target = net.connect(targetPort, "127.0.0.1");
    for (const [from, to] of [[client, target], [target, client]] as const) {
      pairs.add(from);
      from.on("data", (data) => !silent && to.write(data));
      from.on("error", () => {});
      from.on("close", () => {
        pairs.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cut = () => {
    up = false;
    for (const socket of pairs) socket.destroy();
  };
  t.after(() => {
    cut();
    server.close();
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    cut,
    restore: () => (up = true),
    /** Keeps connections open but stops passing data. */
    mute: (value: boolean) => (silent = value),
  };
}
