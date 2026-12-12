# PC Remote — Implementation Plan

Control your PC (shutdown, restart, lock, volume, screenshot, …) from your phone, from anywhere,
via a relay server. Multi-user: every user has their own account and devices, and can never see or
control anyone else's devices.

**Version 2.0** adds media controls with "now playing", open apps (close gracefully), Find my PC,
brightness, keep awake, send-to-clipboard, actions scheduled for a set time, an activity timeline,
a PC passcode (checked only on the PC, sent end-to-end encrypted) and an opt-in, read-only browser
tabs view. v1 PCs, servers and phone apps keep working with v2 ones (protocol negotiation, below).

## 1. Architecture

```
 Phone (PWA)  ──HTTPS (REST)──►  Server (Fastify + Prisma)  ◄──WSS (outbound)──  PC Agent (Electron)
      ▲                              │      │                                     │
      └────WSS (live events)─────────┘      └── PostgreSQL / SQLite               └── fixed command
                                                                                        whitelist
```

* The PC agent always dials **out** to the server (works behind NAT/home routers, no port forwarding).
* The phone never talks to the PC directly. It calls the REST API; the server relays commands over the
  agent's WebSocket and pushes results back to the phone's WebSocket.

## 2. Folder structure

```
pc-remote/
├─ package.json            npm workspaces root (lint/typecheck/test/dev scripts)
├─ tsconfig.base.json      strict TS settings shared by all packages
├─ eslint.config.js        flat config (typescript-eslint, react-hooks)
├─ shared/                 @pc-remote/shared — consumed as TS source by every package
│  └─ src/  commands.ts protocol.ts api.ts validation.ts constants.ts features.ts
│           passcode.ts unlockCrypto.ts (WebCrypto, used by phone and PC) index.ts
├─ server/                 @pc-remote/server
│  ├─ prisma/              schema.prisma (SQLite, source of truth) + migrations
│  │  └─ postgres/         generated PostgreSQL schema + migrations
│  ├─ prisma.config.ts     picks schema/migrations from DATABASE_URL scheme
│  ├─ src/  config, app, db, auth/, routes/, services/, ws/, lib/
│  └─ test/ Vitest integration tests (real SQLite DB per file, real WS sockets)
├─ agent/                  @pc-remote/agent — Electron tray app
│  ├─ src/core/            pure Node (no Electron): executor, platform mappers, connection,
│  │                       api client, system info, dry-run, backoff, passcode (argon2id,
│  │                       lockout, tokens), persisted state (schedule, keep-awake, timeline queue)
│  ├─ src/main/            Electron main process: tray, windows, safeStorage, autostart, IPC
│  ├─ src/preload/         contextBridge API
│  ├─ src/renderer/        window UIs (login, connect phone, passcode, settings, countdown,
│  │                       message, Find my PC alert)
│  └─ test/
├─ web/                    @pc-remote/web — React + Vite PWA
│  ├─ src/  api/, pages/, components/, hooks/, lib/
│  └─ test/ component tests (Testing Library + jsdom)
├─ e2e/                    end-to-end script: real server + simulated (dry-run) agent + phone client
├─ scripts/                icon generator, dev helpers
├─ deploy/                 Caddyfile, render.yaml, railway notes
├─ docker-compose.yml, server/Dockerfile
└─ README.md, DECISIONS.md, PLAN.md, .env.example
```

## 3. Protocol

### REST (all JSON, under `/api`)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | /api/health | – | liveness |
| GET | /api/config | – | public config (web URL for QR codes, limits) |
| POST | /api/auth/signup | – | create account → access token + refresh cookie |
| POST | /api/auth/login | – | login → access token + refresh cookie |
| POST | /api/auth/refresh | refresh cookie | rotate refresh token → new access token |
| POST | /api/auth/logout | refresh cookie | revoke this session |
| POST | /api/auth/logout-all | user | revoke all sessions (+ close their sockets) |
| GET | /api/auth/me | user | current user |
| GET | /api/devices | user | the user's paired devices with live status |
| GET/PATCH/DELETE | /api/devices/:id | user | detail / rename / unpair (revoke) |
| POST | /api/devices/:id/commands | user | send a command (`unlockToken` for a PC with a passcode) |
| POST | /api/devices/:id/unlock | user | v2: relay an end-to-end encrypted passcode check to the PC |
| GET | /api/devices/:id/activity | user | v2: the PC's activity timeline (30 days, newest first) |
| GET | /api/devices/:id/commands | user | recent command history |
| GET | /api/commands/:id | user | one command |
| GET | /api/commands/:id/screenshot | user | screenshot bytes |
| POST | /api/pairing/confirm | user | redeem a 6-digit code |
| POST | /api/agent/register | user | PC registers itself → device token (shown once) |
| GET/PATCH/DELETE | /api/agent/me | device | agent reads / renames / logs out (revokes) itself |
| POST | /api/agent/pairing-code | device | new 6-digit code (old ones invalidated) |

Access token: JWT (HS256, 15 min, `sub`=user, `sid`=session). Refresh token: opaque 256-bit random,
HttpOnly cookie (path `/api/auth`), stored as SHA-256, rotated on every use, reuse ⇒ whole session
revoked. Device token: opaque 256-bit random, stored as SHA-256, revoked on unpair.

### WebSocket

`/ws/agent` (PC) and `/ws/client` (phone). First frame must be `auth` within 10 s.

Agent → server: `auth {token, agentVersion, protocol?, …state}`, `heartbeat {stats, paused, …state}`,
`command_result {commandId, success, result?, error?}`; v2: `media {nowPlaying}`,
`activity {events}`, `unlock_result {requestId, outcome, sealed?, attemptsLeft?, lockedUntil?}`.
v2 state in auth and heartbeats: `features`, `keepAwake`, `scheduled`, `passcode {set, required,
lockedUntil}`, `unlockKey` (public), `tabsSharing`.

Server → agent: `auth_ok {deviceId, name, paired, heartbeatIntervalMs, protocol?}`, `command
{commandId, type, params, expiresAt, auth?: {userId, sessionId, token}}`, `paired {}`,
`renamed {name}`, `error {message}`; v2: `activity_ack {ids}`, `unlock {requestId, origin, request}`.

Phone → server: `auth {accessToken}`.

Server → phone: `auth_ok`, `device_status {deviceId, online, lastSeenAt, stats, paused, …v2 state}`,
`device_media {deviceId, nowPlaying}` (v2), `device_updated {device}`, `device_removed {deviceId}`,
`command_update {command}`.

**Versions:** `PROTOCOL_VERSION = 2`. Each side sends v2 messages only after the other confirmed v2
(the PC in its auth frame, the server in `auth_ok`). v1 frames are parsed leniently, and after
authentication the server ignores messages it does not know instead of closing the socket. Commands
that need a v2 feature are refused with 409 `not_supported` for a PC that does not report it.

**Passcode unlock (v2):** the phone seals `{pin, ts}` for the PC's public key (ECDH P-256 one-time
key + HKDF-SHA-256 + AES-256-GCM, the device id as associated data) and POSTs it to `/unlock`; the
server forwards it with the authenticated `{userId, sessionId}`; the PC checks the argon2id hash and
answers with a token sealed for the phone. Every command then carries the token, which the PC checks
against the user, session and its own list.

Close codes: 4001 unauthorized / token expired, 4003 device revoked, 4008 auth timeout,
4009 replaced by a newer connection, 4000 protocol error.

### Command lifecycle

```
POST command ─► pending ──(sent on agent socket within 60 s)──► delivered ──► succeeded | failed
                  │                                                 └──(no result in 120 s)──► failed
                  └──(not delivered within 60 s)──► expired
```

The `pending → delivered` transition is a conditional update that only succeeds while
`expiresAt > now`, so a command can never be both expired and delivered. Delivery is at-most-once.

## 4. Database schema (Prisma)

* **User** id, email (unique, lower-cased), passwordHash (argon2id), createdAt
* **Session** id, userId, userAgent, createdAt, lastUsedAt, revokedAt
* **RefreshToken** id, sessionId, tokenHash (unique), expiresAt, usedAt, createdAt
* **Device** id, userId, name, platform, hostname, osVersion, agentVersion, tokenHash (unique,
  null when revoked), pairedAt, revoked, revokedAt, lastSeenAt, lastStats, createdAt, updatedAt;
  v2: features (JSON list), state (JSON: keepAwake, scheduled, passcode state, unlockKey,
  tabsSharing; never the passcode or a hash of it)
* **PairingCode** id, deviceId, codeHash (HMAC-SHA256), expiresAt, usedAt, createdAt
* **Command** id, deviceId, userId, type, params (JSON text), status, result (JSON text), error,
  createdAt, expiresAt, deliveredAt, completedAt
* **Screenshot** id, commandId (unique), userId, mime, data (bytes), createdAt (24 h retention)
* **AuditLog** id, userId, deviceId, commandId, action, detail (JSON text), ip, createdAt
  (no foreign keys so the trail survives device/user deletion)
* **ActivityEvent** (v2) id, deviceId (cascade delete), userId, eventId (unique per device, from the
  PC), type, occurredAt, createdAt; deleted after 30 days

v2 migrations (`20261211120000_v2_features_activity`, SQLite and PostgreSQL) only add the two
nullable columns and the new table, so existing users, PCs and history are untouched. Clipboard text
and browser tab titles are never kept in `Command` rows.

JSON columns are stored as text so the same schema works on SQLite and PostgreSQL.

## 5. Build order

1. `shared` — command enum + zod param schemas, protocol messages, API DTOs.
2. `server` — config, Prisma schema + migrations, auth, pairing, devices, commands, WS hub, sweeper.
3. `agent` — core (executor/platform mappers/dry-run/connection) then Electron shell.
4. `web` — API client, live socket, pages, components, PWA manifest + service worker.
5. Tests — server integration, agent unit, web component.
6. `e2e` — real server + simulated dry-run agent + phone client exercising every command.
7. Docs — README, DECISIONS, Docker, deploy guides.

**v2, in phases** (each phase green on lint, type check and every test before it was pushed):

1. Visual redesign of the phone app and the PC app (dark by default, light theme, Inter).
2. New features: media + now playing, open apps, Find my PC, brightness, keep awake, clipboard,
   scheduled actions, activity timeline; protocol 2; additive migrations.
3. PC passcode: argon2id on the PC, end-to-end encrypted unlock, 5-minute session-bound tokens,
   escalating lockout.
4. Opt-in, read-only browser tabs (switched on only on the PC; never stored on the server).
5. Version 2.0.0, e2e for every new command and rule, docs, deploy, installer.
