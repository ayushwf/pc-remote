# Decisions

Choices the spec left open, and why. Newest at the bottom of each section.

## Stack and tooling

- **TypeScript 6.0.3, strict everywhere**, `moduleResolution: Bundler`, explicit `.ts` imports, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`. Workspaces are type-checked with `tsc --noEmit`; runtime code runs through `tsx` (dev) or a bundle (prod).
- **Prisma 7** with two schemas (SQLite for dev, PostgreSQL for production), picked in `prisma.config.ts` from `DATABASE_URL`. JSON columns are stored as text and enums as strings so both databases share one schema shape.
- **Server production build** is a single esbuild bundle (`server/scripts/build.mjs` → `dist/index.js`); npm dependencies stay external.
- **Dev server uses `node --watch --import tsx`** instead of `tsx watch`: under the desktop app's process launcher `tsx watch` started but never listened, while Node's built-in watcher works everywhere.
- **Lint:** `typescript-eslint` recommended-type-checked + React hooks rules. `require-await` is off (Fastify plugins and interface implementations are async without awaiting; the rules that catch real promise bugs stay on). In test files only, `unbound-method` and `no-unsafe-assignment` are off (vitest matchers are typed `any`; asserting on mocked methods is intended).

## Auth and sessions

- **Access token** (JWT, 15 min) is held in memory on the phone; the **refresh token** lives in an HttpOnly cookie (`SameSite=Strict`, `path=/api/auth`, `Secure` in production). Nothing sensitive is in localStorage.
- Refresh tokens are **opaque, stored hashed, rotated on every use and revocable**. Reuse of a rotated token within a **20 s grace window** is tolerated (parallel tabs); later reuse revokes the whole token family.
- The phone refreshes **single-flight** (shared across tabs via `navigator.locks` when available).
- The PC agent's **device token is opaque and hashed** server-side; locally it is encrypted with Electron `safeStorage`. On Linux without a keyring, credentials are kept in memory only (the user signs in again after a restart) rather than written in plain text.
- **Agent "Log out" revokes the device** (and disconnects it), so a signed-out PC can never be controlled.

## Pairing

- The PC registers under the signed-in account, shows a code, and the **phone confirms the code**. Only paired devices are listed on the phone.
- A code belonging to **another user's** device is treated as invalid and is **not consumed** (no cross-account pairing, no denial of service on someone else's code).
- The pairing code travels in the **URL fragment** (`/pair#code=…`), so it never reaches server logs or `Referer` headers.

## Commands

- Fixed enum in `/shared`; every parameter is zod-validated on the phone, the server **and** the agent. Processes are started with `execFile` and argument arrays (`shell: false`); PowerShell snippets are constant and passed with `-EncodedCommand` (some antivirus tools flag this pattern; nothing user-supplied is ever inside them).
- **At-most-once delivery.** Not delivered within 60 s → `expired`. Delivered but no result within 120 s → `failed`. The agent also refuses commands that arrive more than 10 min late.
- **Delayed shutdown timers are managed by the agent** (not `shutdown /t`), so "Cancel scheduled shutdown" works on every OS; if the PC slept more than 2 min past the scheduled time the shutdown is skipped. On Windows `shutdown /a` is also attempted (best effort).
- **Sleep** reports success *before* the PC sleeps (otherwise the result could never be sent). Windows sleep uses `SetSuspendState` (on Modern Standby devices this may hibernate or behave differently). macOS lock uses `pmset displaysleepnow` (locks when "require password immediately" is on). Linux tries several tools in order (`loginctl`, `xdg-screensaver`, …).
- Volume up/down step is 10%.
- **10-second on-screen notice with Cancel** before shutdown, restart and log off. On the phone those three need **hold-to-confirm** (v2; previously a dialog); sleep and lock are a single tap.
- **Pause** (tray) refuses every command; the phone disables controls for a paused PC. Pause and dry-run state are sent in the agent's first (auth) frame so the phone knows immediately.
- Screenshots are stored server-side for 24 h, fetched with authentication only.

## Development safety

- **Dev builds of the agent are always dry-run**; only packaged production builds execute power/session commands. In dry-run the screenshot is a placeholder image and volume is simulated.
- Tests and the e2e script use a process runner that **refuses to start anything**.
- `npm run agent:sim` runs a simulated PC (dry-run + no-spawn runner) for local testing without Electron.
- **The dev server listens on 127.0.0.1 by default**, and refuses to listen on any other address while using the built-in (public) development JWT secret. Production defaults to `0.0.0.0` and requires `JWT_SECRET`.

## Deployment

- **One Docker image** (`server/Dockerfile`, built from the repository root) serves the API, the WebSocket relay and the phone app on one https address, so no CORS setup is needed. Stages: `deps` (server production dependencies only, `npm ci --omit=dev -w @pc-remote/server`), `build` (server bundle + phone app), `runtime` (non-root `node` user, `node:26.13.1-slim` to match the version everything was tested on). A placeholder `postgresql://` URL during the build makes Prisma generate the PostgreSQL client.
- **Migrations run at container start** (`prisma migrate deploy && exec node dist/index.js`), so every platform works the same way without a separate release step.
- **VPS:** Docker Compose with PostgreSQL 17 (no published port) and Caddy for automatic HTTPS. The server port is published on 127.0.0.1 only, and `TRUST_PROXY=1` because Caddy is exactly one hop and overwrites `X-Forwarded-For`.
- **Render / Railway:** `render.yaml` and `railway.json`. The Render Blueprint runs entirely on the **free plan** (`plan: free` for the Docker web service and the PostgreSQL database), so no payment details are needed; omitting `plan` makes Render pick paid plans. Both use the same explicit region, `singapore` (the Render region closest to where the app is used), because free services reach databases only in their own region. `JWT_SECRET` is generated by Render. The free-plan limits (sleeping after 15 idle minutes, a database that expires after 30 days) are documented in the README. The server reads its public address from `RENDER_EXTERNAL_URL` / `RAILWAY_PUBLIC_DOMAIN` when `WEB_ORIGIN` is not set, so no URL needs to be typed in.
- **Production refuses plain http**: `WEB_ORIGIN` (and `PUBLIC_WEB_URL`) must be `https://` in production, except for this computer (`localhost`), and `WEB_ORIGIN` is required unless a platform address is detected.
- **Validation without Docker:** the Docker stages were replayed in a scratch folder with the same `npm ci` workspace filters, and the end-to-end suite (65 checks) passed against that Docker-layout server on a local PostgreSQL (`prisma dev`). The e2e script gained `E2E_SERVER`, `E2E_SERVER_DIR` and `E2E_DATABASE_URL` for this.
- **Windows installers are built in CI** (`.github/workflows/windows-installer.yml`) as well as locally. The workflow publishes each installer as a pre-release (`installer-build-N`) instead of a workflow artifact: artifacts count against the account's Actions storage quota, which blocks every upload once it is full, and release files don't. On PCs with Smart App Control on, Windows blocks unsigned executables, including Electron itself and the helper electron-builder runs to create the NSIS uninstaller, so neither the app nor the installer build can run there. Code signing is the only fix for end users on such PCs.

## Server and transport

- **Single-instance server**: the WebSocket hub and rate limits are in memory. Scaling out needs a shared pub/sub and rate-limit store (documented as a limitation).
- WebSockets authenticate with the **first frame** (no tokens in URLs) and the phone socket's `Origin` must match `WEB_ORIGIN`.
- CORS is locked to `WEB_ORIGIN`; Helmet CSP is strict (`script-src 'self'`, `frame-ancestors 'none'`).

## Phone app (PWA)

- Service worker auto-updates and is registered with a deferred script (CSP-safe). API calls are **never cached**.
- Bare URLs typed in "Open URL" get `https://` prepended; only http(s) is accepted.
- History shows the latest 20 commands; the phone polls only while live updates are disconnected.

## Visual design (v2)

- **One identity for both apps**: dark by default (near-black `#05060b` with soft blue/violet glows), frosted-glass cards, and one accent gradient from electric blue to violet (`#2563eb → #5a4bff → #8b3dff`). A light theme uses the same tokens. Every text colour was checked against its background: all pass WCAG AA (lowest 4.67:1).
- **Inter** is bundled (`@fontsource-variable/inter`, never a CDN). The phone app precaches only the Latin subsets; other scripts load on demand. The PC app ships the two Latin files.
- **Icons**: `lucide-react` / `lucide` 1.88.0, deliberately a week-old release rather than the same-day one. App and PWA icons are still generated from code, now in the brand gradient.
- **Theme choice** is stored locally (`localStorage` on the phone, `settings.json` on the PC, where it also styles the notice and message windows). On the phone `/theme-init.js` applies it before the first paint; it is a same-origin file, so the strict CSP needs no `unsafe-inline`.
- **Hold-to-confirm** lasts 1.2 s, is driven by a timer (so it behaves the same with reduced motion), works with the keyboard (hold Space/Enter), and a quick tap only shows "Keep holding…".
- **Motion** is decorative only and switched off with `prefers-reduced-motion`. Page and card animations use opacity and `backwards` fill, because a lingering `transform` would turn the page into the containing block of fixed toasts and dialogs.
- **Haptics** use `navigator.vibrate` (Android browsers) only after the first user gesture; iOS has no vibration API, so nothing happens there.
- The PC app's windows were reviewed in a browser with a stand-in bridge because Smart App Control blocks unsigned Electron on the development PC. No frontend-design skill was available in this environment.

## v2 features (phase 2)

- **Compatibility first.** Protocol version 2 is negotiated: the PC sends `protocol: 2` in its auth frame and the server answers with its own version in `auth_ok`. Each side sends v2 messages (`media`, `activity`, `activity_ack`) only after the other confirmed v2. v1 frames were parsed leniently, so a v2 PC still works with a v1 server and a v1 PC with the v2 server. After authentication the server now ignores messages it does not understand instead of closing the socket, so a v3 PC will not be disconnected by this server.
- **Features, not versions.** Each PC reports what it can do (`features` in the auth frame and heartbeats, stored in `Device.features`). The server refuses commands needing a missing feature with 409 `not_supported`: "needs the newest PC Remote" for a PC that reports none (v1), "not supported on this PC" otherwise. The phone shows the same two messages in place of the control. Unknown feature names (from a newer PC) are dropped, never rejected.
- **Migrations are additive only**: two nullable columns on `Device` (`features`, `state`) and a new `ActivityEvent` table, for both SQLite and PostgreSQL. Checked on a local PostgreSQL by applying the v1 migration, inserting v1 users/PCs/commands, then deploying v2: every v1 row was unchanged, and the full e2e suite (92 checks) passed on PostgreSQL as well as SQLite.
- **Media**: Windows uses the system media session (`GlobalSystemMediaTransportControlsSessionManager`, through WinRT from a fixed PowerShell script) and falls back to the media keys; "Now playing" comes from a read-only watcher process that prints one JSON line per change (album art scaled to 160 px, at most ~45 KB). macOS controls Spotify or Music only if they are already running (JXA, no now-playing); Linux uses `playerctl` (with `--follow` for now playing).
- **Open apps** lists processes whose main window is really shown (visible and not cloaked, so suspended Store apps and tool windows are left out). "Close" sends `WM_CLOSE` (`CloseMainWindow`, like clicking X), never kills. Before closing, the PC re-reads its window list and refuses anything that is not in it with the same process id and name, and a protected list (Windows shell and session processes, security tools, WebView2 hosts, macOS/Linux desktop shells, PC Remote itself) can never be closed or even listed. Values reach scripts only as environment variables or argv items.
- **Find my PC** opens an always-on-top window with a Web Audio alarm for 10 s and a big "Found it" button (Escape works too). On a real PC it first unmutes and raises the volume to at least 80 %, then restores the previous level and mute state; dry-run never touches the volume.
- **Brightness** uses WMI (`WmiMonitorBrightness`), which only laptop panels support; desktops report no brightness feature, so the phone says "not supported". `brightnessctl` on Linux; not offered on macOS.
- **Keep awake** uses Electron's `powerSaveBlocker('prevent-app-suspension')`: the PC does not sleep, the screen may still turn off. It is remembered across restarts and shown in the tray, the PC window and on the phone.
- **Clipboard** text is checked twice (1-10,000 characters, no NUL). The audit log records only its length, and the server replaces the stored parameters with `{ length }` as soon as the command finishes, fails or expires, so the text is never kept in the history.
- **Scheduled actions** (shutdown/restart/sleep at a set time, 1 minute to 7 days ahead) are kept by the PC in `state.json`, so they run even if the server or phone is offline, and survive a restart of PC Remote. One schedule at a time; a new one replaces the old. Shutdown and restart still show the 10-second notice when the time comes; an action the PC slept through by more than 10 minutes is skipped and recorded. "Cancel shutdown" cancels whatever is scheduled. The phone shows a banner with Cancel; the PC shows one in its window and tray.
- **Activity timeline**: the PC records start-up (once per boot, at the real boot time), sign-in (when started at login), lock/unlock, sleep/wake and the end of the session, queues them in `state.json` (max 500) and sends them when connected. Each event has a UUID; the server upserts on `(deviceId, eventId)` and acknowledges every id, so re-sends after a lost acknowledgement are harmless. Events older than 30 days (or more than 5 minutes in the future) are not stored, and the housekeeping sweep deletes them after 30 days. On Windows a hidden window receives `session-end`, written synchronously because the process may be killed right after. Windows Fast Startup keeps uptime running, so a "shut down" PC may not show a new start-up; sign-in and unlock still appear.
- **Dry-run** simulates every new command (track changes, a fixed app list, brightness, keep-awake) without starting any process; read-only probes still run.

## PC passcode (phase 3)

- **Only on the PC.** The passcode (4-8 digits) is set in the PC app and stored there as an argon2id PHC string (19 MiB, 3 passes, random salt), inside a file encrypted with the OS key store (DPAPI/Keychain/libsecret; plain JSON readable only by the user where Linux has no key store, rather than silently forgetting the passcode on restart). Node's built-in argon2 is used when the runtime has it, otherwise `@noble/hashes` (audited, pure JS); both give identical output. The server stores neither the passcode nor a hash.
- **The server never sees it.** "Sent over the authenticated channel" is implemented end-to-end: the phone encrypts the passcode for the PC's own key (ECDH P-256 one-time key + HKDF-SHA-256 + AES-256-GCM, WebCrypto on both sides, the PC's device id and the direction bound as associated data). The server forwards ciphertext with the user and session it authenticated, and the PC's answer (the token) is sealed for that phone. Tests check the relayed frames, every database table, the audit log and the server's complete debug log for the passcode.
- **Key authenticity**: the phone remembers each PC's key on first use and warns if it changes (reinstall), showing the PC's security code (a SHA-256 fingerprint such as `9717 A7CF D366`) that the PC app also displays, so the two can be compared. Replays are refused: one-time phone keys are remembered, and requests older than 5 minutes are rejected (measured with the server's clock since 2.0.2; it was phone clock vs PC clock, see below).
- **Unlock token**: 32 random bytes, valid 5 minutes (fixed, not sliding), bound to the user and the phone session that unlocked, and known only to the PC that issued it. Every command carries it; the PC checks it before anything else and refuses commands without a valid one, even from a v1 server. The server also refuses early (403 `unlock_required`) when the PC reports a passcode, and passes the token to the PC in memory only; it is never written to the database or the audit log. The PC keeps only SHA-256 hashes of valid tokens, so a restart of PC Remote does not lock phones out mid-session. Changing or resetting the passcode, a lockout, or signing out revokes all tokens. On the phone the token lives in memory only: reloading the page means unlocking again.
- **Lockout** (enforced on the PC, which survives restarts): 5 wrong attempts lock passcode entry for 5 minutes, then 15 min, 1 h, 4 h and 24 h for each further run; a correct passcode resets the escalation. Attempts are checked one at a time, so parallel guesses cannot race the counter. The server also rate-limits unlock requests (10 a minute per user). Each wrong attempt shows a notification on the PC and goes into the activity timeline, as do lockouts, changes and resets.
- **Required for new pairings, offered to existing ones**: a PC paired with v2 refuses commands until a passcode is set (the PC app shows a "Choose a passcode" step right after pairing, and the phone says "Finish setting up"). PCs that were already paired before the update keep working without one; the PC app and the phone suggest adding one.
- **Change and forgot**: changing needs the current passcode. "Forgot passcode" sets a new one without the old one, after a native confirmation, and only in the PC app: physical access to the PC is the trust anchor, so the phone and the server cannot reset it. What stays visible while locked: the PC's online status and live gauges (heartbeats), the activity timeline and the command history; every control is hidden behind the keypad.

## Browser tabs (phase 4)

- **Opt-in on the PC only.** Off by default. It is switched on only in the PC app (Settings, or the tray menu), after a native confirmation that explains what the phone will see, and only when a passcode is set. There is no command, endpoint or device field the phone could use to switch it on; the server refuses viewing while it is off (409 `tabs_off`), and the PC refuses it again. The state is stored on the PC and only reported to the server.
- **Transparent.** While it is on, the tray icon shows an eye marker (generated with the other icons) and its tooltip and menu say so. Every view shows the PC notification "Open tabs were viewed from your phone" and adds "Open tabs viewed from the phone" to the activity timeline, as do switching it on and off.
- **Passcode and read-only.** Viewing needs an unlock with the passcode (the PC refuses even with sharing on if no passcode is set). The only command is `list_tabs`; nothing can open, close, switch or reload a tab.
- **How the tabs are read (Windows, best effort):** a fixed, read-only PowerShell script uses UI Automation (the accessibility API screen readers use) to read the tab strips of Chrome, Edge, Brave and Firefox windows: tab titles and which tab is showing, no URLs. A window whose tabs cannot be read is listed with its window title, and if UI Automation finds nothing the script falls back to each browser's main window title. The phone labels the list as best effort and says when only titles were available. macOS and Linux report the feature as not supported. On the development PC no browser window was open, so the script was checked to run and return an empty list, and the tab-strip reading is covered by parser tests; the window-title fallback uses the same mechanism as Open apps, which was checked live.
- **Never stored.** Tab titles are browsing history: the server passes them to the phone live and stores only `{ count, redacted: true }` in the command row; the audit log records only the command type. Reopening the history on the phone says the list is not kept and offers to refresh it. Dry-run returns a fixed sample list and never reads the real browsers.

## Shipping 2.0 (phase 5)

- **One version for everything:** all five packages, `/api/health` and the installer
  (`PC-Remote-Setup-2.0.0.exe`) say 2.0.0. The phone app does not need to match the PC app: each
  PC reports its features, and the phone adapts.
- **Upgrade order:** server first (its migration is additive, so v1 phones and PCs keep working
  against it), then phones (the PWA updates itself), then PCs (the installer upgrades in place;
  credentials, pairing and settings are kept). A PC paired before 2.0 is not forced to set a
  passcode; one paired with 2.0 is.
- **E2E coverage:** every command type including the v2 ones, the passcode flow (required after
  pairing, wrong passcode, lockout, reset, tokens from another session or user, the passcode never
  on the server) and the browser-tabs opt-in rules run against the real server with a dry-run PC.
  The suite was also run against PostgreSQL (`prisma dev`), with the v2 schema.
- **The simulated PC** (`npm run agent:sim`) got `--passcode` and `--tabs`, because a newly paired
  PC refuses commands until it has a passcode.

## 2.0.1: passcode hashing inside Electron

- **The bug:** in the installed app, setting a passcode failed with "Argon2 algorithm not supported". Electron's Node uses BoringSSL, where `crypto.argon2Sync` exists but throws; the fallback to `@noble/hashes` only happened when the function was missing. All tests ran on plain Node (OpenSSL), where the built-in argon2 works, and the PC app's screens were only checked in a browser because Smart App Control blocks unsigned Electron on the development PC.
- **The fix:** the built-in argon2 is tried once and, if it throws for any reason, noble's argon2id is used from then on. Same parameters (19 MiB, 3 passes) and byte-identical output, so hashes made either way verify either way (a hash made by Node's built-in argon2 is part of the tests).
- **Off the main thread:** pure-JavaScript argon2id takes about half a second, so the PC app hashes in a worker thread. The worker is bundled into `main.js` as a string and started with `new Worker(source, { eval: true })`, so there is no extra file to load from `app.asar`; if it cannot run, hashing falls back to in-process noble, which yields to the event loop every 10 ms.
- **The rest of the passcode crypto under Electron:** WebCrypto ECDH P-256, HKDF-SHA-256, AES-256-GCM, SHA-256, `getRandomValues`, and `randomBytes`/`createHash`/`timingSafeEqual`/`randomUUID`. As insurance against a runtime whose WebCrypto lacks HKDF, key derivation falls back to an RFC 5869 HKDF built from WebCrypto HMAC (same output, checked against the RFC test vector and against WebCrypto HKDF).
- **Checked in the real runtime:** `npm run check:electron-crypto -w @pc-remote/agent` runs all of that (with a request sealed by plain Node, and the worker thread) inside Electron, once as Electron's Node and once as a real Electron main process. The Windows installer workflow runs it before building, so an installer is only published if it passes.

## 2.0.2: unlocking when the phone's or the PC's clock is wrong

- **The bug:** with 2.0.1 on real devices, unlocking from the phone failed with "The PC could not read the request. Reload the page and try again." That message stood for every request the PC refused as invalid, and the PC's log said only "not sealed for this PC" or "old request", so the reason could not be told apart from the phone.
- **Root cause:** an unlock request carried the phone's clock (`ts`), and the PC refused it if that differed from the PC's own clock by more than 5 minutes (replay protection). Real devices often disagree by more than that, for example a Windows PC on the wrong time zone with the clock set by hand, or one that has not synced its clock yet. Nothing else in PC Remote noticed: command expiry only refuses commands that arrive late, so a PC whose clock is behind runs them fine. Every test had the phone and the PC on one machine, so one clock.
- **How it was found:** a new end-to-end test (`npm run test:browser-unlock`) runs the production phone app in a real Chromium against the real server and the PC app's own service in a real Electron main process, on the Windows runner. With correct clocks every path worked (sealing in Chromium, opening in Electron with BoringSSL, the encrypted passcode file, the argon2id worker), which ruled out the crypto, the keys and the device id. Giving the test PC a clock 13 h 30 min behind reproduced the user's error exactly; the new precise log line said "the phone's clock and this PC's clock are 13 h 30 min apart".
- **The fix:** the request's age is measured with the server's clock. The phone learns it from the `Date` header of the server's answers (API answers are now `cache-control: no-store`, and CORS exposes `Date` for a web app on another origin) and time-stamps requests with it; the server adds `serverTime` to the `unlock` message it relays, and the PC checks the age against that. Both fields are optional additions to non-strict schemas, so 2.0.1 PCs and phones keep working with the 2.0.2 server (with the old clock check).
- **Trusting the server's clock is acceptable here:** the age check is defence in depth against a replayed request after a PC restart (within a run, one-time phone keys are refused anyway). Only the relay could replay a request, and a replay gains it nothing: the PC's answer is sealed for the phone's one-time key, which the server never has, and a wrong-passcode replay could at most count an attempt, which the server can disrupt anyway by not relaying.
- **The PC's clock elsewhere:** `auth_ok` now carries `serverTime` too. The PC keeps the offset to the server's clock and uses it to judge late commands and to report a lockout's end in the server's time (the phone compares it with its own server-corrected clock); its own app and its lockout enforcement stay on its own clock. When its clock is more than 5 minutes off it logs a warning that says by how much.
- **Precise refusals:** the PC answers `invalid` with a `reason` (`key_mismatch`, `clock`, `replay`, `bad_request`, `no_key`, `error`) and logs exactly which step failed: loading its own key, the phone's one-time key, key agreement, AES-GCM authentication (with this PC's device id and security code to compare with the phone's), the payload (field names and problem kinds only), or the clock (with both times). Nothing in these messages contains the passcode, a key or decrypted text; the JSON parser's message is never used because it quotes its input. The server turns each reason into a specific message for the phone and records it in the audit log; on `key_mismatch` the phone fetches the PC's current key.
- **Robustness found on the way:** saving the passcode state after an attempt can no longer turn a right or wrong passcode into "invalid" (the answer stands; the failure is logged), file replacement on Windows retries briefly when antivirus or the indexer holds the new file (`EPERM`/`EBUSY`/`EACCES`), and a phone whose live connection reconnects now gets the PC's current key in its first status message.
- **Same code path in the test as in the app:** the PC app now builds its service in `src/main/appService.ts`, which `main.ts` and the test's Electron entry both call.

## Desktop agent

- Auto-start is offered only for packaged builds; dev builds use a separate user-data folder.
- The settings screen warns when the server URL is `http://` (not encrypted).
- App icons are generated from code (`npm run icons`), so no binary assets need to be trusted.
