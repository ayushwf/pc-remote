# PC Remote

Control your computer from your phone, from anywhere: shut down (now, later or at a set time),
restart, sleep, lock, log off, control music and videos (with what is playing), close apps, find
your PC with a loud alert, change the volume and brightness, keep it awake, send text to its
clipboard, show a message, take a screenshot, open a web page, and see live status (CPU, RAM,
battery, uptime) and a timeline of what happened on the PC. A passcode that only the PC knows
protects every command.

Anyone can sign up. Every account has its own PCs, and **nobody can see or control another
person's PCs**. The server checks that on every request, and tests prove it.

PC Remote has three parts:

| Part | Folder | What it is |
|---|---|---|
| **Server** | `server/` | Accounts, pairing and the relay between phones and PCs. Node.js, Fastify, WebSockets, Prisma; PostgreSQL in production, SQLite for development. Also serves the phone app. |
| **PC app** | `agent/` | A small tray app (Electron) for Windows, also macOS and Linux. It keeps one **outbound** connection to the server, so it works behind home routers with no port forwarding. |
| **Phone app** | `web/` | An installable web app (PWA, React + Vite). Open it in the phone's browser and add it to the home screen. |
| Shared | `shared/` | The fixed command list, validation schemas and message types used by all three. |

**Contents:** [What's new in 2.0](#whats-new-in-20) · [The screens](#the-screens) ·
[How it works](#how-it-works) ·
[Local development](#local-development-one-command) · [Tests](#tests) ·
[Deploy: VPS + Docker + Caddy](#deploy-on-a-vps-with-docker-and-caddy) ·
[Deploy: Render (free)](#deploy-on-render-free-plan) · [Deploy: Railway](#deploy-on-railway) ·
[Build the Windows installer](#build-the-windows-installer) ·
[Upgrading from 1.x](#upgrading-from-1x) ·
[Getting started (new users)](#getting-started-as-a-new-user) ·
[Configuration reference](#configuration-reference) · [Security](#security) ·
[Known limitations](#known-limitations)

---

## What's new in 2.0

* **A new look** for the phone app and the PC app: dark by default (with a light theme), frosted
  glass, a blue-to-violet accent, the Inter font, animated gauges and hold-to-confirm buttons for
  shutdown and restart.
* **Media**: play/pause, next and previous, with **Now playing** (title, artist, app, album art)
  from the Windows media session.
* **Open apps**: see the apps with a window open and **close** one gracefully (like clicking X;
  system processes can never be closed).
* **Find my PC**: a loud alert for 10 seconds with a big **Found it** button on the PC.
* **Brightness** (laptop screens), **keep awake**, and **send text to the PC's clipboard**.
* **Schedule** a shutdown, restart or sleep for a set time (up to 7 days ahead). The PC keeps the
  schedule itself, so it runs even if the server or the phone is offline; both show a banner with
  **Cancel**.
* **Activity timeline**: start-ups, sign-ins, locks and unlocks, sleep and wake, sign-outs and
  passcode events, kept for 30 days.
* **PC passcode** (4-8 digits): kept and checked only on the PC, typed on the phone's keypad and
  sent end-to-end encrypted, so the server never sees it. An unlock lasts 5 minutes; wrong
  attempts lock the keypad for longer and longer, and the PC shows a notification.
* **Browser tabs** (opt-in, read-only): after you switch it on in the PC app, the phone can list
  the tabs open in Chrome, Edge, Brave and Firefox. The PC announces every view.

Where a PC can't do something (no brightness control on a desktop monitor, a feature of a newer
version), the phone says "not supported on this PC" or asks to update PC Remote there. PCs still
running 1.x keep working with everything they had.

## The screens

* **Phone, My PCs:** a card per PC with its system icon, name, online or offline (and when it was
  last seen), and CPU and RAM at a glance.
* **Phone, a PC:** live gauges for CPU, RAM and battery, uptime, and banners for dry-run, paused or a
  scheduled action. Below: **Power** (hold Shut down or Restart to confirm, optionally in 1, 5 or
  30 minutes; tap Sleep or Lock; Log off; Cancel; **Schedule for later** with a date and time),
  **Media** (now playing with album art and controls, volume), **Apps** (open apps with Close,
  Browser tabs, open a web page), **Tools** (Find my PC, Screenshot, Status, Keep awake,
  Brightness, Send to clipboard, Show a message) and **Security** (the activity timeline and the
  command history). A PC with a passcode shows the status and a keypad instead of the controls
  until it is unlocked; an **Unlocked 4:59** chip in the top bar counts down and locks again.
* **Phone, Browser tabs:** the tabs grouped by browser window, the one showing marked; or, while it
  is off, where to switch it on.
* **PC app:** sign in; name the PC; **Connect your phone** with a QR code in a glowing card and the
  6-digit code; **Choose a passcode** right after pairing; then the home screen with the status,
  banners (scheduled action with Cancel, paused, passcode suggestion), the **Passcode** card
  (change, forgot), **Settings** (pause, keep awake, browser tabs, start with the computer, theme)
  and recent activity.
* **PC notices:** the 10-second countdown ring with Cancel and Now; the message window; the Find my
  PC alert with **Found it**; the tray icon with a status dot (and an eye while browser tabs can be
  viewed).

## How it works

```
┌──────────────────┐   HTTPS: REST API    ┌────────────────────┐   WSS, opened by the PC   ┌──────────────────┐
│ Phone app (PWA)  │ ───────────────────► │       Server       │ ◄───────────────────────► │  PC app (tray)   │
│ sign in, pair,   │                      │ accounts, pairing, │   ► commands              │ runs only the    │
│ send commands    │ ◄─────────────────── │ relay, audit log   │   ◄ results, heartbeats   │ fixed command    │
└──────────────────┘   WSS: live status   └─────────┬──────────┘                           │ list             │
                          and results               │ Prisma                               └──────────────────┘
                                          ┌─────────▼──────────┐
                                          │ PostgreSQL         │
                                          │ (SQLite in dev)    │
                                          └────────────────────┘
```

The phone never talks to the PC directly. A command travels like this:

```mermaid
sequenceDiagram
    participant P as Phone app
    participant S as Server
    participant A as PC app
    P->>S: POST /api/devices/{id}/commands  {"type": "lock"}
    Note over S: Is this PC the user's? Valid parameters?<br/>Rate limit. Audit log. Expires in 60 s.
    S->>A: command (over the PC's WebSocket)
    Note over A: Validates again, runs the hardcoded<br/>action (development builds only log it)
    A->>S: command_result
    S->>P: command_update (live), kept in history and audit log
```

If the PC is offline and the command can't be delivered within 60 seconds, it is marked
**expired** and never runs later. A shutdown sent at night therefore can't fire the next morning.
Shutdown, restart and log off show a 10-second notice with **Cancel** on the PC before they run.

With a passcode, the phone first unlocks the PC: it encrypts the passcode for the PC's own key and
the server only passes the sealed message on. The PC checks it and returns a 5-minute token, sealed
for that phone, which then goes with every command.

Protocol details, the data model and the command lifecycle are in [PLAN.md](PLAN.md). Choices
the original spec left open are in [DECISIONS.md](DECISIONS.md).

---

## Local development (one command)

You need **Node.js 22.22 or newer** (developed on Node 26) and npm 10 or newer, on Windows, macOS or Linux.

```bash
npm install
npm run dev
```

`npm run dev` starts three things:

* the **server** on http://localhost:8080, with a SQLite database (`server/dev.db`, created and
  migrated automatically);
* the **phone app** on http://localhost:5173 (open it in your browser; it forwards `/api` and `/ws`
  to the server);
* the **PC app** in dry-run mode, pointed at the local server. The first start downloads the
  Electron runtime (about 100 MB).

Then:

1. Open http://localhost:5173 and create an account.
2. In the PC app window, sign in with the same account and name the PC.
3. The PC app shows **Connect your phone** with a QR code and a 6-digit code.
4. In the phone app, tap **Pair a PC** and type the code.
5. Open the PC on the dashboard and press buttons. The PC app's **Recent activity** list and log
   show what it *would* have done.

> **Dry run.** Development builds of the PC app *never* shut down, restart, sleep, lock or log off
> the computer, whatever `DRY_RUN` says. They log `[DRY RUN] would run: …` instead. Only an
> installer built with `npm run agent:dist:win` (or `dist:mac` / `dist:linux`) executes real
> commands, and even then `DRY_RUN=true` forces dry run.

**Without Electron:** `npm run dev:core` starts only the server and the phone app. A simulated PC
(the real PC-app core in dry-run mode, unable to start any program) can then pair with it:

```bash
npm run agent:sim -- --email you@example.com --password "at least 8 chars" --signup --name "Test PC" --passcode 2580 --tabs
```

It prints a pairing code; leave out `--signup` if the account already exists. A newly paired PC
needs a passcode before it accepts commands, so `--passcode` sets one (the phone asks for it);
`--tabs` lets the phone view a simulated list of browser tabs.

**Trying it on your phone before deploying.** The dev server only listens on this computer. To reach
it from a phone on the same Wi-Fi, start the server with `HOST=0.0.0.0`, a `JWT_SECRET` of 32+
random characters and `WEB_ORIGIN=http://<this-PC's-LAN-IP>:5173`, and the phone app with
`npm run dev -w @pc-remote/web -- --host`. Browsers only allow the camera over HTTPS, so type the
6-digit code instead of scanning. Deploying (below) is usually quicker.

### Useful scripts

| Command | What it does |
|---|---|
| `npm run dev` | Server + phone app + PC app (dry run) |
| `npm run dev:core` | Server + phone app only |
| `npm run agent:sim -- …` | Simulated dry-run PC, no Electron needed |
| `npm run lint` · `npm run typecheck` · `npm test` | Checks (see [Tests](#tests)) |
| `npm run build` | Production builds of the server, phone app and PC app |
| `npm run agent:dist:win` | Windows installer (see [below](#build-the-windows-installer)) |
| `npm run db:migrate` | Apply database migrations |
| `npm run icons` | Regenerate the app icons from code |

### Changing the database schema

`server/prisma/schema.prisma` (SQLite) is the source of truth, and the PostgreSQL schema is
generated from it:

1. Edit `server/prisma/schema.prisma`, then `npm run db:migrate:dev -w @pc-remote/server -- --name <change>`.
2. `npm run db:sync-postgres -w @pc-remote/server` regenerates `server/prisma/postgres/schema.prisma`
   (a test fails if the two drift apart).
3. Create the matching PostgreSQL migration in `server/prisma/postgres/migrations/<timestamp>_<change>/migration.sql`,
   for example with `npx prisma migrate diff --from-schema <previous postgres schema> --to-schema prisma/postgres/schema.prisma --script`.

---

## Tests

All three must pass with zero errors:

```bash
npm run lint        # ESLint (typescript-eslint, type-aware) on every package
npm run typecheck   # tsc --noEmit (strict) on every package, the e2e script and scripts/
npm test            # unit and component tests of every package, then the end-to-end test
```

* **Server** (Vitest, real SQLite database per file, real WebSockets): sign-up and login, refresh
  token rotation and reuse detection, logout and logout-everywhere, pairing (valid, expired, reused,
  wrong, rate-limited), **cross-user isolation** (user A cannot see, pair, rename, unpair or
  command user B's PCs), the command lifecycle including the 60-second expiry, input validation,
  revocation disconnecting the PC, configuration; v2 feature checks, the unlock relay (and that
  the server never sees the passcode), tokens never stored, clipboard and tab privacy, the
  timeline and v1 compatibility.
* **PC app** (Vitest): each platform's command mapper with a mocked process runner, asserting the
  exact program and arguments; parameter validation; dry-run behaviour; reconnection with backoff;
  heartbeats; the power-action notice; v2 commands, schedules, the passcode (argon2id, lockout,
  tokens bound to session, user and PC, replays), browser tabs rules and protocol negotiation.
* **Phone app** (Vitest + Testing Library): sign-in and sign-up, pairing, the dashboard, the device
  screen, confirmation dialogs, settings, live updates.
* **End-to-end** (`npm run test:e2e`): starts the real server and a simulated dry-run PC, then acts
  as two phones. It signs up, pairs, sets the passcode and unlocks, sends **every command type**
  and checks the results, plus validation, isolation, the timeline, now playing, offline expiry,
  pause, the browser-tabs opt-in rules, wrong passcodes and the lockout, tokens from another
  session or user, the passcode reset, a search for the passcode on the server, rename, unpair and
  the audit log (108 checks). Its process runner refuses to start any program, so nothing runs on
  the test machine.

* **Unlock in a real browser** (`npm run test:browser-unlock`): the production build of the phone
  app in a real Chromium (Playwright, phone-sized) signs in, pairs and unlocks a PC: the web app's
  own code seals the passcode, the real server relays it, and the PC app's own service (its
  OS-encrypted passcode file and argon2id worker, built exactly as in the app) opens it in a real
  Electron main process. The PC's clock runs 13 h 30 min behind and a second phone's 3 h 17 min
  ahead, because real devices rarely agree on the time. It also checks a wrong passcode, a dry-run
  command, an unlock after a reload, the PC's log, and that the passcode is in no log. The Windows
  workflows run it on every installer build (`npx playwright install chromium` first); locally,
  `-- --node --browser msedge` runs the PC side in plain Node with the installed Edge.

The end-to-end test can also run against a production-style server and PostgreSQL:
`E2E_SERVER=bundle` runs `server/dist/index.js` (after `npm run build -w @pc-remote/server`),
`E2E_SERVER_DIR=<folder>` runs a server from another folder, and `E2E_DATABASE_URL=postgresql://…`
uses that (empty) database instead of a temporary SQLite file.

---

## Deploying

Every option runs the same Docker image ([`server/Dockerfile`](server/Dockerfile)): API,
WebSocket relay and phone app on one HTTPS address. Pending database migrations are applied each
time the container starts.

**HTTPS is required in production.** The server refuses a plain `http://` `WEB_ORIGIN`, and
phones only install the app and allow the camera on HTTPS.

### Deploy on a VPS with Docker and Caddy

[`docker-compose.yml`](docker-compose.yml) runs three containers. **server** is PC Remote,
**db** is PostgreSQL 17 (not reachable from outside), and **caddy** is the HTTPS reverse proxy.
Caddy gets and renews a Let's Encrypt certificate automatically
([`deploy/Caddyfile`](deploy/Caddyfile)).

1. **Get a server**: any Linux VPS with 1 GB RAM. Install Docker Engine and the Compose plugin
   ([docs.docker.com/engine/install](https://docs.docker.com/engine/install/)).
2. **Point a domain at it**: an `A` record (and `AAAA` for IPv6) such as `remote.example.com` →
   the VPS's IP address. Open ports **80** and **443** (TCP) and **443/UDP**, for example
   `sudo ufw allow 22,80,443/tcp && sudo ufw allow 443/udp`.
3. **Configure and start**:

   ```bash
   git clone <your copy of this repository> pc-remote && cd pc-remote
   cp deploy/docker.env.example .env
   nano .env      # DOMAIN, POSTGRES_PASSWORD (openssl rand -hex 24), JWT_SECRET (openssl rand -hex 32)
   docker compose up -d --build
   ```

4. **Check**: `docker compose ps` (all running, server "healthy"), `docker compose logs -f server`,
   and open `https://<your domain>` on your phone.
5. **Update**: `git pull && docker compose up -d --build`.
6. **Back up** the database: `docker compose exec db pg_dump -U pcremote pcremote > pc-remote-backup.sql`.

The server's port is published on `127.0.0.1:8080` only, so `curl http://127.0.0.1:8080/api/health`
works on the VPS itself and everything else goes through Caddy. `TRUST_PROXY=1` tells the server
there is exactly one proxy in front, so rate limits see the real client address.

### Deploy on Render (free plan)

[`render.yaml`](render.yaml) is a Render Blueprint that runs entirely on Render's **free plan**, so
Render doesn't ask for payment details. It creates the **pc-remote** web service from the
Dockerfile and a **pc-remote-db** PostgreSQL database that only Render services can reach, and it
generates a random `JWT_SECRET`. There is nothing to type in.

1. Push this repository to your GitHub (or GitLab) account.
2. In Render: **New → Blueprint**, pick the repository and confirm. Render builds and deploys it
   (the first build takes a few minutes).
3. Open the service's URL (`https://pc-remote-xxxx.onrender.com`). The server reads its own public
   address from Render's `RENDER_EXTERNAL_URL`, so there is nothing else to set.
4. **Custom domain:** add it to the service in Render, then set the environment variable
   `WEB_ORIGIN=https://remote.example.com`. Separate several addresses with commas.

**Free-plan limits** ([Render's docs](https://render.com/docs/free)). They are fine for trying
PC Remote, but not for everyday use:

* **The service sleeps after 15 minutes without traffic.** While at least one PC is connected, its
  heartbeat (every 30 seconds) keeps the service awake. With no PC online it goes to sleep, and
  the next visit or PC reconnection wakes it, which takes about a minute. During that minute the
  phone app may say it can't reach the server; try again shortly. PCs reconnect by themselves
  within about a minute.
* **750 free hours a month per workspace.** A service that stays awake all month uses about
  744 hours, so keep it the only free web service in the workspace. Otherwise Render suspends it
  until the next month.
* **The free database expires 30 days after it is created.** Render emails you before that. You
  then have 14 days to upgrade it to a paid plan; after that, Render deletes it, with all accounts,
  paired PCs and history. To start over on the free plan instead, delete the expired database in
  the Render Dashboard and run **Manual Sync** on the Blueprint to create a new one. Everyone then
  signs up and pairs their PCs again.
* The free database holds 1 GB and has no backups, and a workspace can have only one free
  database.
* Render may restart free services at any time. PCs and phones reconnect automatically.

**Moving to paid plans:** change both `plan: free` lines in `render.yaml` to paid plans (for
example `0.5c-512mb` for the web service and `0.1c-256mb` for the database) and sync the Blueprint,
or change each plan in the Render Dashboard.

**Region:** the Blueprint uses `singapore` for both the service and the database. They must match,
because a free service can only reach a database in its own region. If you're far from Southeast
Asia, change both to a closer region (`oregon`, `ohio`, `virginia` or `frankfurt`) before the
first deploy; the region can't be changed afterwards.

### Deploy on Railway

[`railway.json`](railway.json) tells Railway to build `server/Dockerfile` and to use
`/api/health` as its health check.

1. **New Project → Deploy from GitHub repo** and pick this repository.
2. In the project: **+ New → Database → PostgreSQL**.
3. In the PC Remote service, **Variables**:
   * `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   * `JWT_SECRET` = a random value (`openssl rand -hex 32`)
   * `TRUST_PROXY` = `true`
4. **Settings → Networking → Generate Domain**. The server reads it from Railway's
   `RAILWAY_PUBLIC_DOMAIN`. For a custom domain, also set `WEB_ORIGIN=https://remote.example.com`.

### Any other host

```bash
docker build -f server/Dockerfile -t pc-remote-server .     # from the repository root
docker run -p 8080:8080 -e DATABASE_URL=postgresql://… -e JWT_SECRET=… -e WEB_ORIGIN=https://remote.example.com pc-remote-server
```

Put an HTTPS reverse proxy in front and set `TRUST_PROXY` to match it (see the
[reference](#server)).

---

## Build the Windows installer

On Windows, from the repository root, set your server's address and build:

```powershell
$env:PCREMOTE_SERVER_URL = "https://remote.example.com"
npm run agent:dist:win
```

The installer is written to **`agent/release/PC-Remote-Setup-2.0.2.exe`**. `PCREMOTE_SERVER_URL`
becomes the default server address in the app, and users can still change it there. Without it,
the build defaults to `http://localhost:8080` and prints a warning.

* **This build executes real commands.** A phone can shut that PC down. To try an installed copy
  safely, start it with the environment variable `DRY_RUN=true`.
* **Code signing.** The installer is unsigned, so Windows SmartScreen shows "Windows protected
  your PC" (**More info → Run anyway**). To sign it, set `CSC_LINK` (path or base64 of a `.pfx`
  certificate) and `CSC_KEY_PASSWORD` before building; electron-builder signs automatically.
* **Smart App Control.** On Windows 11 PCs where Smart App Control is on (Windows Security → App &
  browser control), unsigned apps are **blocked outright**, with no "Run anyway". That includes
  this app, the Electron runtime used by `npm run dev`, and a helper program electron-builder runs
  while building the installer. On such a PC, build in CI (below) or on another PC, and test
  on a PC without Smart App Control. Signing with a trusted code-signing certificate is the only way
  to run on Smart App Control PCs.
* **Build in the cloud instead:** push the repository to GitHub, open **Actions → Windows installer
  → Run workflow** and enter your server address
  ([`.github/workflows/windows-installer.yml`](.github/workflows/windows-installer.yml)). It runs
  lint, type checks and all tests first, then publishes the installer as a pre-release on the
  repository's **Releases** page ("PC Remote installer (build N)"; the run's summary links to it).
  Download `PC-Remote-Setup-<version>.exe` from there. It uses a release rather than a workflow
  artifact because artifacts count against the account's Actions storage quota, and a full quota
  blocks the upload. Add the secrets `WINDOWS_CSC_LINK` and `WINDOWS_CSC_KEY_PASSWORD` to sign.
* **A zip instead of an installer** (for a quick test on another PC; unzip and run `PC Remote.exe`):
  in `agent/`, run `npm run build:prod`, then
  `npx electron-builder --config electron-builder.yml --win zip '-c.win.artifactName=PC-Remote-${version}-win-x64.${ext}'`.
* **macOS and Linux:** run `npm run dist:mac -w @pc-remote/agent` on a Mac (`.dmg`; it must be
  signed and notarised to open without warnings), or `npm run dist:linux -w @pc-remote/agent`
  (`.AppImage` and `.deb`).

---

## Upgrading from 1.x

1. **Server first.** Deploy 2.0 as usual (on Render, pushing to `main` does it). The database
   migration runs automatically on start and only adds columns and a table: accounts, paired PCs
   and the command history stay as they are.
2. **Phones** pick up the new app by themselves (it is a PWA): reopen it, or pull to refresh.
3. **PCs:** run `PC-Remote-Setup-2.0.2.exe` (or newer) over the old version. The PC stays signed in and
   paired. PC Remote then suggests a passcode (recommended); until you set one, the PC keeps
   working as before. PCs that are not updated yet keep working with the 1.x features, and the
   phone shows "needs the newest PC Remote" for the new ones.

## Getting started as a new user

1. **On your phone**, open your PC Remote address (for example `https://remote.example.com`) and
   tap **Create an account**. Your password needs at least 8 characters.
2. **Add it to your home screen**:
   * iPhone (Safari): **Share → Add to Home Screen**
   * Android (Chrome): **⋮ → Install app** (or Add to Home screen)
3. **On your PC**, run `PC-Remote-Setup-<version>.exe`. If SmartScreen warns, choose
   **More info → Run anyway**.
4. In PC Remote on the PC, **sign in** with the same account (or create it there), then confirm
   the PC's name. It defaults to the computer's name.
5. The PC shows **Connect your phone**, with a QR code and a 6-digit code that is valid for 5
   minutes (**New code** makes another).
6. On the phone, tap **Pair a PC**. Either **Scan QR code** or type the 6 digits. The PC shows
   **Paired ✓**, then asks you to **choose a passcode** (4-8 digits). It is stored only on the PC;
   the phone asks for it before it can control the PC, and an unlock lasts 5 minutes.
7. Tap your PC on the phone to control it:
   * Shut down (now, or in 1, 5 or 30 minutes), restart and log off ask you to confirm. The PC then
     shows a 10-second notice in which anyone at the PC can press **Cancel**.
   * Cancel a scheduled shutdown, sleep, lock, volume, show a message, take a screenshot, open a
     web page and refresh the status.
   * The history shows whether each command **succeeded**, **failed** or **expired** (the PC was
     offline for more than 60 seconds).
8. **On the PC**, the tray icon's menu offers **Pause remote control** (the PC refuses every
   command until you resume), **Open PC Remote**, **Log out of this PC** (which also removes it
   from your phone) and **Quit**. PC Remote starts with Windows; you can turn that off in its
   window.
9. **In the phone app's settings** you can rename or unpair a PC, log out, and **log out of all
   sessions** if you lose a phone.
10. **Forgot the passcode?** Reset it in PC Remote on the PC (Passcode → Forgot passcode?). It can
    only be changed or reset there, never from the phone.
11. **Browser tabs** stay off until you switch them on in PC Remote on the PC (Settings). While on,
    the tray icon shows an eye and the PC shows a notification each time the tabs are viewed.

You can pair several PCs. Each appears on the dashboard with a live online/offline status.

---

## Configuration reference

### Server

Environment variables only. For local development, `server/.env` or `.env` at the repository root
is read too (see [`.env.example`](.env.example)). Never commit real values.

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | `development` | `production` enables the production checks below; `test` is for tests. |
| `DATABASE_URL` | `file:./dev.db` | `postgresql://user:pass@host:5432/db` in production; `file:` = SQLite (relative to `server/`). |
| `JWT_SECRET` | dev-only value | **Required in production.** 32+ random characters (`openssl rand -hex 32`). |
| `WEB_ORIGIN` | dev: `http://localhost:5173` | **Required in production** unless on Render/Railway. The phone app's address(es), comma-separated; must be `https://` in production. CORS and WebSocket origins are locked to it. |
| `PUBLIC_WEB_URL` | first `WEB_ORIGIN` | Address used in QR codes and pairing links. |
| `RENDER_EXTERNAL_URL` / `RAILWAY_PUBLIC_DOMAIN` | set by the platform | Used as `WEB_ORIGIN` when that is not set. |
| `HOST` | dev: `127.0.0.1`, production: `0.0.0.0` | Listen address. Any address other than this computer needs a real `JWT_SECRET`. |
| `PORT` | `8080` | Listen port (Render and Railway set it). |
| `SERVE_WEB` | `false` (`true` in the Docker image) | Serve the built phone app (`web/dist`) from the server. |
| `WEB_DIST_DIR` | `../web/dist` | Where the built phone app is. |
| `TRUST_PROXY` | off | Behind a reverse proxy: `1` (one proxy, e.g. Caddy), `true` (Render, Railway), or a list of proxy addresses/CIDRs. Rate limits use the client address this produces. |
| `LOG_LEVEL` | `info` | `fatal` … `trace`, or `silent`. |
| `LOG_PRETTY` | `true` in development | Human-readable logs instead of JSON. |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | Access token lifetime (15 min). |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Session lifetime without use. |
| `REFRESH_REUSE_GRACE_SECONDS` | `20` | A just-rotated refresh token may be replayed this long (parallel tabs) before it counts as theft. |
| `COMMAND_TTL_SECONDS` | `60` | Undelivered commands expire after this. |
| `COMMAND_RESULT_TIMEOUT_SECONDS` | `120` | Delivered commands with no result are marked failed after this. |
| `PAIRING_CODE_TTL_SECONDS` | `300` | Pairing code lifetime. |
| `HEARTBEAT_INTERVAL_MS` | `30000` | How often PCs report status. |
| `SCREENSHOT_RETENTION_HOURS` | `24` | Screenshots are deleted after this. |
| `COOKIE_SECURE` | `true` in production | `Secure` flag of the refresh cookie. |
| `COOKIE_SAMESITE` | `strict` | `strict`, `lax` or `none` (`none` requires `COOKIE_SECURE=true`). |
| `RATE_LIMIT_LOGIN_PER_MINUTE` | `10` | Per IP address. |
| `RATE_LIMIT_SIGNUP_PER_HOUR` | `20` | Per IP address. |
| `RATE_LIMIT_PAIRING_PER_MINUTE` | `5` | Pairing attempts per account. |
| `RATE_LIMIT_COMMANDS_PER_MINUTE` | `30` | Commands per account. |

Docker Compose itself reads three values from `.env` (see
[`deploy/docker.env.example`](deploy/docker.env.example)): `DOMAIN`, `POSTGRES_PASSWORD` and
`JWT_SECRET`.

### PC app

| Variable | When | Meaning |
|---|---|---|
| `PCREMOTE_SERVER_URL` | build time (`agent:dist:*`) | Default server address in the installer. In development it is also read at start. |
| `DRY_RUN` | run time | `true` forces dry run in an installed (production) build. Development builds are always dry run. |
| `PCREMOTE_LOG_LEVEL` | run time | `debug` for more detail. The log is `%APPDATA%\PC Remote\logs\agent.log` on Windows (`C:\Users\<you>\AppData\Roaming\PC Remote\logs\agent.log`; development builds use `PC Remote (dev)`), and **Open logs** in the app shows it. It records each unlock attempt and, for a refused one, exactly why, never the passcode or a key. |

### Phone app

| Variable | When | Meaning |
|---|---|---|
| `VITE_API_URL` | build time | Only if the phone app is hosted apart from the server: the server's `https://` address. By default it uses its own address. |
| `PCREMOTE_API_PROXY` | development | Where `npm run dev` forwards `/api` and `/ws` (default `http://localhost:8080`). |

---

## Security

* **No shell commands from the phone, ever.** Commands come from a fixed list in
  `shared/src/commands.ts`. The PC app maps each one to a hardcoded program and arguments and
  starts it with `execFile` (no shell). Parameters (volume %, message text, URL) are validated with
  zod on the phone, the server *and* the PC, and are never put into a shell string.
* **Passwords** are hashed with argon2id and must have at least 8 characters.
* **Sessions:** access tokens are JWTs that last 15 minutes and live only in the phone app's
  memory. Refresh tokens are random values in an HttpOnly, SameSite=Strict cookie. They are stored
  hashed, rotated on every use and revocable, and reusing an old one revokes the whole session.
* **PC credentials:** each PC gets its own random device token, stored hashed on the server and
  encrypted with the operating system's keychain on the PC (Electron `safeStorage`), never in plain
  text. Unpairing or logging out revokes it and disconnects the PC immediately.
* **Isolation:** every request checks that the PC belongs to the signed-in user. Tests prove that
  user A cannot see, pair, rename, unpair or command user B's PCs.
* **Pairing codes** have 6 digits, last 5 minutes, work once, are rate-limited, and are replaced
  when a new one is made.
* **Rate limits** apply to sign-up, login, pairing and commands. Strict security headers (CSP,
  HSTS, frame protection) are sent, and CORS and WebSocket origins are locked to `WEB_ORIGIN`.
* **Audit log:** who sent which command to which PC, when, and the result, plus sign-ins, pairing,
  revocations and passcode unlock attempts (outcome only).
* **PC passcode (2.0):** set, stored (argon2id hash in a file encrypted with the OS key store) and
  checked **only on the PC**. The phone encrypts it end-to-end for the PC's key (ECDH P-256, HKDF,
  AES-256-GCM); the server relays ciphertext and never sees, stores or logs the passcode or a hash
  of it (tests search every table and the full server log). A correct passcode returns a 5-minute
  token bound to that PC, user and phone session; every command must carry it, and the PC refuses
  commands without one. Five wrong attempts lock the keypad for 5 minutes, then 15 minutes, 1, 4
  and 24 hours, enforced on the PC with a notification each time. Changing or resetting it is only
  possible in the PC app, and revokes every unlock. The phone remembers each PC's key and warns if
  it changes; both screens show the same security code to compare.
* **Unlocking does not depend on the devices' clocks (2.0.2):** an unlock request is refused if it
  is more than 5 minutes old (replay protection). Its age is measured with the server's clock: the
  phone time-stamps the request by the server's clock (from the `Date` header of the server's
  answers) and the server tells the PC its time when it relays the request, so a phone or PC whose
  clock or time zone is wrong can still unlock. The PC also uses the server's clock for command
  expiry and for lockout times shown on the phone, and its log says when its own clock is off.
* **Passcode hashing in the PC app:** Electron's Node is built on BoringSSL, whose built-in argon2
  throws "not supported", so the app uses the audited pure-JavaScript argon2id from
  `@noble/hashes` (same parameters and output, so hashes stay valid either way) in a worker
  thread. The Windows installer workflow runs all passcode crypto inside the real Electron runtime
  before building (`npm run check:electron-crypto -w @pc-remote/agent`).
* **Browser tabs (2.0):** off by default, switched on only in the PC app after a confirmation (the
  phone has no way to do it), needs a passcode, read-only, announced on the PC every time, and the
  titles are never stored on the server.
* **Sensitive data is not kept:** clipboard text is removed from the command as soon as it has
  finished (the audit log only records its length), tab titles are never stored, and activity
  events are deleted after 30 days.
* **Open apps:** the PC closes only apps that are in its current window list (same process id and
  name), only by asking them to close, and never protected system processes.
* **Secrets** come only from environment variables. `.env` files are git-ignored and never copied
  into the Docker image.

---

## Known limitations

* **A PC that is switched off can't be turned on.** A sleeping or hibernating PC is offline too.
  Wake-on-LAN is out of scope: it needs a device on the same local network.
* **Commands are only for PCs that are online.** A command that can't be delivered within 60
  seconds expires and never runs later.
* **One server instance.** Live connections and rate limits are kept in memory, so run a single
  instance. Several instances would need a shared message bus and rate-limit store.
* **Unsigned installers** trigger SmartScreen on Windows and Gatekeeper on macOS until you add
  code-signing certificates.
* **Windows:** sleep uses `SetSuspendState`. On "Modern Standby" laptops it may hibernate or behave
  differently. Volume and battery use fixed PowerShell scripts passed with `-EncodedCommand`, which
  some antivirus products flag.
* **macOS:** shutdown, restart, log off and volume use Apple Events, so allow PC Remote under
  Privacy & Security → Automation. Screenshots need Screen Recording permission. Lock puts the
  display to sleep, which locks the Mac only if a password is required immediately after sleep.
* **Linux:** commands depend on the desktop environment's tools (`systemctl`, `loginctl`,
  `xdg-screensaver`/`gnome-screensaver-command`/`dm-tool`, `wpctl`/`pactl`/`amixer`,
  `xdg-open`). Without a desktop keyring the sign-in is not remembered after a restart.
* **QR scanning needs HTTPS** (the camera). Over plain HTTP, type the 6-digit code.
* **Screenshots** are stored in the database for 24 hours.
* **2.0 features by system:** "Now playing" and browser tabs are Windows features (now playing
  also works on Linux with `playerctl`). On macOS, media controls work with Spotify and Music only.
  Brightness works on built-in laptop screens (WMI on Windows, `brightnessctl` on Linux), not on
  most desktop monitors. Open apps uses `wmctrl` on Linux.
* **Browser tabs are best effort:** they are read from the browsers' tab strips with UI Automation;
  if that is not possible, each window shows only its current tab (the window title).
* **Timeline gaps:** with Windows Fast Startup a "shut down" PC is hibernated, so it may not record
  a new start-up (sign-in and unlock still appear). Events from a PC that was offline arrive when it
  reconnects.
* **Find my PC** plays the alert only while the PC is awake and signed in.
* **Login rate limits are per IP address**, so `TRUST_PROXY` must match your proxy setup or limits
  may see the proxy's address instead of the client's.
