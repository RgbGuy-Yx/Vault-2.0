export type Config = {
  host: string;
  port: number;
  redisUrl: string;
  allowedOrigins: ReadonlySet<string>;
  trustProxyHops: number;
  roomTtlMs: number;
  mediaInOpenRooms: boolean;
  limits: {
    createPerMinute: number;
    joinPerMinute: number;
    socketsPerMinute: number;
  };
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} must be set. See .env.example.`);
  return value;
}

function integer(env: Env, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${name} must be a whole number from 0 to ${max}`);
  }
  return value;
}

function boolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (raw !== "true" && raw !== "false") throw new Error(`${name} must be true or false`);
  return raw === "true";
}

function parseOrigins(raw: string): Set<string> {
  const origins = raw.split(",").map((part) => part.trim()).filter(Boolean);
  for (const origin of origins) {
    if (!/^https?:\/\//.test(origin) || !URL.canParse(origin) || new URL(origin).origin !== origin) {
      throw new Error("ALLOWED_ORIGINS must list exact origins, such as https://vault.example");
    }
  }
  if (origins.length === 0) throw new Error("ALLOWED_ORIGINS must list at least one origin");
  return new Set(origins);
}

function parseRedisUrl(raw: string): string {
  // Error text must not include the URL: it contains the password.
  if (!URL.canParse(raw)) throw new Error("REDIS_URL is not a valid URL");
  const url = new URL(raw);
  if (url.protocol === "rediss:") return raw;
  if (url.protocol === "redis:" && LOOPBACK.has(url.hostname)) return raw;
  throw new Error("REDIS_URL must use rediss:// (TLS) unless Redis is on localhost");
}

/** Upstash's REST token is also its Redis password, so its REST settings are enough to connect. */
function redisUrl(env: Env): string {
  const rest = env.UPSTASH_REDIS_REST_URL?.trim();
  if (env.REDIS_URL?.trim() || !rest) return parseRedisUrl(required(env, "REDIS_URL"));
  if (!URL.canParse(rest)) throw new Error("UPSTASH_REDIS_REST_URL is not a valid URL");
  const token = encodeURIComponent(required(env, "UPSTASH_REDIS_REST_TOKEN"));
  return `rediss://default:${token}@${new URL(rest).hostname}:6379`;
}

export function loadConfig(env: Env): Config {
  return {
    host: env.API_HOST?.trim() || "0.0.0.0",
    port: integer(env, "PORT", 4000, 65535),
    redisUrl: redisUrl(env),
    allowedOrigins: parseOrigins(required(env, "ALLOWED_ORIGINS")),
    trustProxyHops: integer(env, "TRUST_PROXY_HOPS", 0, 10),
    roomTtlMs: 10 * 60 * 1000,
    mediaInOpenRooms: boolean(env, "MEDIA_IN_OPEN_ROOMS", true),
    limits: { createPerMinute: 10, joinPerMinute: 30, socketsPerMinute: 60 },
  };
}
