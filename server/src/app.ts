import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv6, type AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { Config } from "./config.js";
import { Hub } from "./hub.js";
import { MinuteCounter } from "./limits.js";
import { log } from "./log.js";
import type { ApiErrorCode } from "./protocol.js";
import { hashToken, Store } from "./store.js";
import { isRoomId, isToken, MAX_FRAME_BYTES } from "./validate.js";

const MAX_BODY_BYTES = 1024;
const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  gone: 410,
  room_full: 409,
  too_large: 413,
  rate_limited: 429,
  unavailable: 503,
};

class ApiError extends Error {
  constructor(readonly code: ApiErrorCode) {
    super(code);
  }
}

/** The visitor's address, used only as a rate-limit key. */
function clientAddress(req: IncomingMessage, trustedHops: number): string {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((part) => part.trim());
  // Each trusted proxy appends one entry, so count from the right. Entries
  // further left were supplied by the client and can be forged.
  const claimed = trustedHops > 0 ? forwarded.at(-trustedHops) : undefined;
  const address = (claimed || req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
  if (!isIPv6(address)) return address;
  // One IPv6 user controls a whole /64, so limit that.
  const [head = "", tail] = address.split("::");
  const left = head.split(":").filter(Boolean);
  const right = tail?.split(":").filter(Boolean) ?? [];
  const middle = tail === undefined ? [] : Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0");
  return [...left, ...middle, ...right].slice(0, 4).map((part) => parseInt(part, 16).toString(16)).join(":");
}

/** No endpoint takes a body, so read and discard a small one and refuse the rest. */
async function discardBody(req: IncomingMessage): Promise<void> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) throw new ApiError("too_large");
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ApiError("too_large");
  }
}

export async function startServer(config: Config) {
  const store = new Store(config.redisUrl);
  const hub = new Hub(store, config.mediaInOpenRooms);
  const socketLimit = new MinuteCounter(config.limits.socketsPerMinute);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

  const originAllowed = (req: IncomingMessage) => config.allowedOrigins.has(req.headers.origin ?? "");

  async function limit(req: IncomingMessage, action: string, perMinute: number): Promise<void> {
    const allowed = await store.withinLimit(action, clientAddress(req, config.trustProxyHops), perMinute);
    if (!allowed) throw new ApiError("rate_limited");
  }

  async function route(req: IncomingMessage, path: string): Promise<{ status: number; body?: unknown }> {
    // Always 200: a Redis outage must not make the host restart us. Some uptime monitors send HEAD.
    if (path === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      return { status: 200, body: { redis: store.healthy } };
    }
    if (req.method !== "POST") throw new ApiError("not_found");
    if (!originAllowed(req)) throw new ApiError("forbidden");
    await discardBody(req);

    if (path === "/api/rooms") {
      await limit(req, "create", config.limits.createPerMinute);
      return { status: 201, body: await store.createRoom(config.roomTtlMs) };
    }

    const [, roomId, action] = /^\/api\/rooms\/([^/]+)\/(join|destroy)$/.exec(path) ?? [];
    if (!action) throw new ApiError("not_found");
    const random = action === "join" && roomId === "random";
    if (!random && !isRoomId(roomId)) throw new ApiError("bad_request");
    await limit(req, action, config.limits.joinPerMinute);

    if (action === "join") {
      const session = await store.joinRoom(
        random ? null : roomId!, clientAddress(req, config.trustProxyHops), config.roomTtlMs,
      );
      if (session === "gone") throw new ApiError("gone");
      if (session === "full") throw new ApiError("room_full");
      if (random) hub.releaseSeatLater(session.roomId, hashToken(session.token));
      return { status: 200, body: session };
    }

    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!isToken(token)) throw new ApiError("unauthorized");
    const result = await store.destroyRoom(roomId!, token);
    if (result === "gone") throw new ApiError("gone");
    if (result === "denied") throw new ApiError("unauthorized");
    return { status: 204 };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Vary", "Origin");
    if (originAllowed(req)) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin!);
      res.setHeader("Access-Control-Expose-Headers", "Retry-After");
    }

    if (req.method === "OPTIONS") {
      if (originAllowed(req)) {
        res.setHeader("Access-Control-Allow-Methods", "POST");
        res.setHeader("Access-Control-Allow-Headers", "Authorization");
        res.setHeader("Access-Control-Max-Age", "600");
      }
      res.writeHead(originAllowed(req) ? 204 : 403).end();
      return;
    }

    let status: number;
    let body: unknown;
    try {
      ({ status, body } = await route(req, (req.url ?? "/").split("?")[0]!));
    } catch (error) {
      if (!(error instanceof ApiError)) log("request_failed", error);
      const code = error instanceof ApiError ? error.code : "unavailable";
      status = STATUS[code];
      body = { error: code };
      if (code === "rate_limited") res.setHeader("Retry-After", "60");
      if (code === "too_large") res.setHeader("Connection", "close");
    }
    if (res.destroyed) return;
    if (body === undefined) {
      res.writeHead(status).end();
    } else {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    }
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch((error) => {
      log("response_failed", error);
      res.destroy();
    });
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", (error) => log("upgrade_error", error));
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

    if (req.url !== "/ws") return refuse("404 Not Found");
    if (!originAllowed(req)) return refuse("403 Forbidden");
    if (!socketLimit.take(clientAddress(req, config.trustProxyHops))) return refuse("429 Too Many Requests");
    wss.handleUpgrade(req, socket, head, (ws) => hub.accept(ws));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    async close(): Promise<void> {
      hub.stop();
      socketLimit.stop();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      // Give clients a moment to receive the close frame, then cut them off.
      const force = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
        server.closeAllConnections();
      }, 2_000);
      await closed;
      clearTimeout(force);
      store.close();
    },
  };
}
