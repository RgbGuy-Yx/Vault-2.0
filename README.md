# Vault

Anonymous, real-time chat rooms that close after 10 minutes. No accounts.

- **Private rooms** hold two people, join by link only, and lock when the second joins.
- **Open rooms** seat up to five strangers at random. They are **not end-to-end encrypted**. Destroying the room or kicking someone takes a majority vote.
- In private rooms, messages and names are encrypted in the browser with AES-256-GCM. The key is the part of the link after the `#`, which browsers never send to a server.
- Photos and voice notes work in both kinds of room, up to 1 MB each. In open rooms each person can send 3 photos and 5 voice notes, and two reports remove the sender.
- Messages are relayed, never stored. Photos and voice notes pass only through the server's memory, never Redis. If you're offline when one is sent, you won't get it later.
- Either person can destroy a private room, which deletes its data and closes it for everyone.

In private rooms the server can still see when messages are sent and how long they are. Until the room locks, anyone with the full link can take the second seat.

## How it fits together

| Part | Where | What it does |
|---|---|---|
| Web app | `/` (Next.js) | UI only |
| Server | `/server` (Node, TypeScript) | Room API and WebSockets |
| Redis | Upstash in production, Docker locally | Room state with a TTL, and pub/sub between servers |

You can run several servers against one Redis, except that photos and voice notes only reach people on the same server. They keep only open sockets and short-lived rate-limit counters in memory.

## Run locally

Needs Node 22.9+ and Docker.

```bash
npm install
cp .env.example .env
npm run redis        # local Redis in Docker
npm run dev:server   # terminal 1
npm run dev          # terminal 2, then open http://localhost:3000
```

Production builds:

```bash
npm run build:server && npm run start:server
npm run build && npm start
```

## Configuration

| Variable | Used by | Notes |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | Web app, at build time | For example `https://api.example.com` |
| `NEXT_PUBLIC_WS_URL` | Web app, at build time | For example `wss://api.example.com` |
| `ALLOWED_ORIGINS` | Server | Exact web app origins, separated by commas |
| `REDIS_URL` | Server | Must be `rediss://` unless Redis is on localhost |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Server | Used together when `REDIS_URL` is not set |
| `TRUST_PROXY_HOPS` | Server, optional | Reverse proxies in front of it. **3 on Render**. Too low and visitors share rate limits; too high and they can be dodged |
| `MEDIA_IN_OPEN_ROOMS` | Server, optional | `false` switches off photos and voice notes in open rooms. Default `true` |
| `PORT`, `API_HOST` | Server, optional | Default `4000` and `0.0.0.0` |

## Checks

```bash
npm run lint
npm run typecheck
npm test             # server and client logic, needs Redis
npm run test:e2e     # two browsers on production builds; build first
```

The browser test uses installed Chrome and Edge. Set `E2E_BROWSERS=chrome` to use one.

## API

Every request needs an allowed `Origin`. Types are in `server/src/protocol.ts`.

| Request | Result |
|---|---|
| `POST /api/rooms` | Creates a room and returns the creator's session |
| `POST /api/rooms/:id/join` | Takes a seat in a private room and returns the session |
| `POST /api/rooms/random/join` | Takes a seat in a random open room, or a new one |
| `POST /api/rooms/:id/destroy` | Private rooms only. Needs `Authorization: Bearer <token>` |
| `GET /health` | Always 200 while the server runs. The body says whether Redis is connected. Sends no Redis commands |

The WebSocket is at `/ws`. The first frame must be `{"type":"auth","roomId","token"}`.
