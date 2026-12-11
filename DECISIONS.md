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

## Desktop agent

- Auto-start is offered only for packaged builds; dev builds use a separate user-data folder.
- The settings screen warns when the server URL is `http://` (not encrypted).
- App icons are generated from code (`npm run icons`), so no binary assets need to be trusted.
