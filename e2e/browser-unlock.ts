/**
 * Unlocks a PC with its passcode from the phone app in a real browser, end to end:
 *
 *   phone   the real web app (production build, served by the server as on Render) in a real
 *           Chromium driven by Playwright, phone-sized: signs in, pairs, enters the passcode on
 *           the keypad. The web app's own WebCrypto code seals the request.
 *   server  the real server with a fresh SQLite database; it only relays the sealed request.
 *   PC      the PC app's own AgentService (agent/src/main/appService.ts) in a real Electron main
 *           process: OS-encrypted passcode file, argon2id worker thread and the app's unlock
 *           handling (agent/test/electron/unlockPc.ts) opening what the browser sealed.
 *
 * SAFETY: the PC runs in DRY RUN with a process runner that starts nothing.
 *
 *   npm run test:browser-unlock                              Electron + Playwright's Chromium (CI)
 *   npm run test:browser-unlock -- --node --browser msedge   PC in plain Node, installed Edge
 * Needs `npx playwright install chromium` once (unless --browser names an installed one).
 * Builds the web app first (skip with --no-build). Exit code 0 = every check passed.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { type Browser, chromium, devices, type Page } from 'playwright';
import {
  assert,
  assertEqual,
  check,
  freePort,
  log,
  migrate,
  must,
  results,
  ROOT,
  section,
  type ServerHandle,
  startServer,
  stopServer,
  waitForHealth,
} from './support.ts';

const { values: options } = parseArgs({
  options: {
    node: { type: 'boolean', default: false },
    browser: { type: 'string', default: 'chromium' },
    'no-build': { type: 'boolean', default: false },
  },
});

const EMAIL = 'unlock-test@pc-remote.test';
const PASSWORD = 'unlock test password 123';
/** Distinctive digits, so a search of every log for them cannot hit anything else. */
const PIN = '86420975';
const WRONG_PIN = '13572468';
/**
 * Real devices rarely agree on the time: the PC runs 13 h 30 min behind (a wrong time zone with
 * the clock set by hand), and a second phone runs 3 h 17 min ahead. Unlocking must not care.
 */
const PC_CLOCK_SKEW_MS = -(13 * 60 + 30) * 60_000;
const PHONE_CLOCK_SKEW_MS = (3 * 60 + 17) * 60_000;

const AGENT_DIR = path.join(ROOT, 'agent');
const WEB_DIR = path.join(ROOT, 'web');

// ----- building --------------------------------------------------------------------------------

function buildWeb(): void {
  const require = createRequire(path.join(WEB_DIR, 'package.json'));
  const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
  execFileSync(process.execPath, [vite, 'build', '--logLevel', 'warn'], { cwd: WEB_DIR, stdio: 'inherit' });
}

/** Bundles the PC side like scripts/build.mjs bundles the app, worker embedded. */
async function buildPc(outDir: string): Promise<string> {
  // Minified, like the installer's build.
  const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', minify: true, logLevel: 'warning' } as const;
  const worker = await build({
    ...common,
    entryPoints: [path.join(AGENT_DIR, 'src/core/argon2Worker.ts')],
    outfile: path.join(outDir, 'argon2Worker.js'),
    write: false,
  });
  const workerSource = worker.outputFiles.find((file) => file.path.endsWith('.js'))?.text;
  if (!workerSource) throw new Error('the passcode worker bundle is missing');
  const outfile = path.join(outDir, 'unlock-pc.js');
  await build({
    ...common,
    entryPoints: [path.join(AGENT_DIR, 'test/electron/unlockPc.ts')],
    outfile,
    external: ['electron'],
    define: { __PCREMOTE_ARGON2_WORKER__: JSON.stringify(workerSource) },
  });
  return outfile;
}

// ----- the PC process --------------------------------------------------------------------------

interface PcEvent {
  event: string;
  [key: string]: unknown;
}

class PcProcess {
  readonly output: string[] = [];
  private readonly events: PcEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly exited: Promise<unknown>;

  constructor(
    private readonly child: ChildProcess,
    private readonly dataDir: string,
  ) {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) this.onLine(line);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) this.onLine(line);
    });
    this.exited = once(child, 'exit');
  }

  private onLine(line: string): void {
    if (line.startsWith('@@pc ')) {
      this.events.push(JSON.parse(line.slice('@@pc '.length)) as PcEvent);
      for (const wake of this.waiters) wake();
      return;
    }
    if (!line) return;
    this.output.push(line);
    log(`         ${line}`);
  }

  async next(event: string, ms: number): Promise<PcEvent> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.events.find((entry) => entry.event === event);
      if (found) return found;
      if (this.child.exitCode !== null) throw new Error(`the PC exited (code ${this.child.exitCode}) before "${event}"`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`the PC did not report "${event}" within ${ms / 1000} s`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(left, 500));
        this.waiters.add(wake);
      });
    }
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return;
    writeFileSync(path.join(this.dataDir, 'stop'), '');
    await Promise.race([this.exited, delay(15_000)]);
    if (this.child.exitCode === null) this.child.kill();
  }
}

function startPc(bundle: string, env: Record<string, string>): PcProcess {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  let command = process.execPath;
  let args = [bundle];
  if (!options.node) {
    // From Node, the electron package exports the path of the Electron binary.
    command = createRequire(path.join(AGENT_DIR, 'package.json'))('electron') as string;
    args = [bundle, '--disable-gpu'];
    // Even an empty ELECTRON_RUN_AS_NODE would make it plain Node instead of a main process.
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  const child = spawn(command, args, { cwd: AGENT_DIR, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return new PcProcess(child, env.PCREMOTE_TEST_DATA ?? '');
}

// ----- the phone (browser) ---------------------------------------------------------------------

async function enterPasscode(page: Page, pin: string): Promise<void> {
  const keypad = page.getByRole('group', { name: 'Passcode keypad' });
  for (const digit of pin) await keypad.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
}

/** The keypad's answer: the unlocked chip, or the error the phone shows. */
async function unlockOutcome(page: Page): Promise<{ unlocked: boolean; error: string | null }> {
  const chip = page.getByRole('button', { name: /^Unlocked for/ });
  const alert = page.locator('.passcode-gate [role="alert"]');
  await Promise.race([chip.waitFor({ timeout: 30_000 }), alert.waitFor({ timeout: 30_000 })]).catch(() => undefined);
  if (await chip.isVisible()) return { unlocked: true, error: null };
  return { unlocked: false, error: (await alert.isVisible()) ? await alert.innerText() : null };
}

// ----- the scenario ----------------------------------------------------------------------------

async function run(): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pc-remote-unlock-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const databaseUrl = `file:${path.join(tmp, 'server.db')}`;
  const pcData = path.join(tmp, 'pc');
  let server: ServerHandle | null = null;
  let pc: PcProcess | null = null;
  let browser: Browser | null = null;
  const browserProblems: string[] = [];

  log(`PC Remote browser unlock test (PC: ${options.node ? 'plain Node' : 'Electron main process'}, phone: ${options.browser})`);
  try {
    section('Build');
    if (!options['no-build']) await must('web app built for production', () => Promise.resolve(buildWeb()));
    assert(existsSync(path.join(WEB_DIR, 'dist', 'index.html')), 'web/dist is missing: build the web app first');
    const pcBundle = await must('PC side bundled (argon2 worker embedded as in the app)', () => buildPc(path.join(AGENT_DIR, '.check')));

    section('Server');
    await must('database migrated', () => Promise.resolve(migrate(databaseUrl)));
    server = startServer({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      JWT_SECRET: `unlock-${Math.random().toString(36).slice(2)}-${'x'.repeat(40)}`,
      WEB_ORIGIN: baseUrl,
      PUBLIC_WEB_URL: baseUrl,
      SERVE_WEB: 'true',
      WEB_DIST_DIR: path.join(WEB_DIR, 'dist'),
      LOG_LEVEL: 'debug',
      LOG_PRETTY: 'false',
    });
    const handle = server;
    await must('server started, serving the web app', () => waitForHealth(baseUrl, handle));
    await must('account created', async () => {
      const response = await fetch(`${baseUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pc-remote-client': 'web' },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      });
      assertEqual(response.status, 201, 'signup');
    });

    section(`${options.node ? 'PC (plain Node, in-memory stores)' : 'PC (Electron main process, the app’s own stores)'}, clock 13 h 30 min behind`);
    pc = startPc(pcBundle, {
      PCREMOTE_TEST_CLOCK_SKEW_MS: String(PC_CLOCK_SKEW_MS),
      PCREMOTE_TEST_DATA: pcData,
      PCREMOTE_TEST_SERVER: baseUrl,
      PCREMOTE_TEST_EMAIL: EMAIL,
      PCREMOTE_TEST_PASSWORD: PASSWORD,
      PCREMOTE_TEST_PIN: PIN,
    });
    const thePc = pc;
    const ready = await must('PC signed in, registered and online', () => thePc.next('ready', 90_000));
    const deviceId = String(ready.deviceId);
    const logFile = String(ready.logFile);
    if (!options.node) {
      await check('the PC runs as an Electron main process with its passcode file on disk', () => {
        assertEqual(ready.processType, 'browser', 'process type');
        assert(typeof ready.electron === 'string', 'not run by Electron');
        assert(ready.passcodeFile === true, 'no passcode file was written in the user-data folder');
        return `Electron ${String(ready.electron)}`;
      });
    }

    section(`Phone (${options.browser}, Pixel 7 screen)`);
    browser = await chromium.launch({ channel: options.browser });
    const context = await browser.newContext({ ...devices['Pixel 7'], baseURL: baseUrl });
    const page = await context.newPage();
    page.on('pageerror', (error) => browserProblems.push(`page error: ${error.message}`));
    page.on('console', (message) => {
      // HTTP errors the app handles (401 before signing in, 403 for a wrong passcode) are logged
      // by the browser as "Failed to load resource"; anything else is a real problem.
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
        browserProblems.push(`console: ${message.text()}`);
      }
    });
    await must('the phone signs in', async () => {
      await page.goto('/login');
      await page.getByLabel('Email').fill(EMAIL);
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(`${baseUrl}/`);
    });
    await must('the phone pairs with the code shown on the PC', async () => {
      await page.goto(`/pair#code=${String(ready.code)}`);
      await page.getByRole('heading', { name: /^Paired with/ }).waitFor({ timeout: 30_000 });
    });
    await must('the PC sees the pairing and sets its passcode', async () => {
      await thePc.next('paired', 30_000);
      await thePc.next('passcode', 30_000);
    });
    const passcode = await thePc.next('passcode', 1);
    await must('the phone shows the keypad for the PC', async () => {
      await page.goto(`/devices/${deviceId}`);
      await page.getByRole('heading', { name: 'Enter the passcode' }).waitFor({ timeout: 30_000 });
    });
    await check('the phone shows the same security code as the PC', async () => {
      const shown = page.locator('.gate-foot .mono');
      await shown.waitFor({ timeout: 10_000 });
      assertEqual(await shown.innerText(), String(passcode.securityCode), 'security code');
      return String(passcode.securityCode);
    });

    await check('a wrong passcode is refused as wrong (the PC opened the sealed request)', async () => {
      await enterPasscode(page, WRONG_PIN);
      const outcome = await unlockOutcome(page);
      assert(!outcome.unlocked, 'a wrong passcode unlocked the PC');
      assert(outcome.error?.startsWith('Wrong passcode'), `the phone showed: ${outcome.error ?? 'nothing'}`);
      return outcome.error ?? undefined;
    });
    const unlocked = await check('the right passcode unlocks the PC', async () => {
      await enterPasscode(page, PIN);
      const outcome = await unlockOutcome(page);
      assert(outcome.unlocked, `not unlocked; the phone showed: ${outcome.error ?? 'nothing'}`);
    });
    if (unlocked) {
      await check('a command from the unlocked phone runs on the PC (dry run)', async () => {
        await page.getByRole('button', { name: 'Lock', exact: true }).click();
        const toast = page.locator('.toast');
        await page.locator('.toast.success').waitFor({ timeout: 30_000 }).catch(() => undefined);
        assert(await page.locator('.toast.success').isVisible(), `no success; the phone showed: ${(await toast.allInnerTexts()).join(' / ') || 'nothing'}`);
      });
      await check('after a reload (unlocks are kept in memory only) the passcode unlocks again', async () => {
        await page.reload();
        await page.getByRole('heading', { name: 'Enter the passcode' }).waitFor({ timeout: 30_000 });
        await enterPasscode(page, PIN);
        const outcome = await unlockOutcome(page);
        assert(outcome.unlocked, `not unlocked; the phone showed: ${outcome.error ?? 'nothing'}`);
      });
    }

    section(`A second phone (${options.browser}) whose clock runs 3 h 17 min ahead`);
    const aheadContext = await browser.newContext({ ...devices['Pixel 7'], baseURL: baseUrl });
    await aheadContext.clock.install({ time: Date.now() + PHONE_CLOCK_SKEW_MS });
    const ahead = await aheadContext.newPage();
    ahead.on('pageerror', (error) => browserProblems.push(`page error (second phone): ${error.message}`));
    await must('the second phone signs in and shows the keypad', async () => {
      await ahead.goto('/login');
      await ahead.getByLabel('Email').fill(EMAIL);
      await ahead.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await ahead.getByRole('button', { name: 'Sign in', exact: true }).click();
      await ahead.waitForURL(`${baseUrl}/`);
      await ahead.goto(`/devices/${deviceId}`);
      await ahead.getByRole('heading', { name: 'Enter the passcode' }).waitFor({ timeout: 30_000 });
      const skew = await ahead.evaluate(() => Date.now()) - Date.now();
      assert(Math.abs(skew - PHONE_CLOCK_SKEW_MS) < 60_000, `the second phone's clock is off by ${skew} ms, not ${PHONE_CLOCK_SKEW_MS}`);
    });
    await check('the passcode unlocks from the phone with the wrong clock too', async () => {
      await enterPasscode(ahead, PIN);
      const outcome = await unlockOutcome(ahead);
      assert(outcome.unlocked, `not unlocked; the phone showed: ${outcome.error ?? 'nothing'}`);
    });

    section('Logs');
    const pcLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    await check('the PC logged each unlock attempt and refused none as unreadable', () => {
      assert(pcLog.includes('A phone sent a wrong passcode'), 'no log line for the wrong passcode');
      assert(pcLog.includes('A phone unlocked this PC with the passcode'), 'no log line for the unlock');
      const refused = pcLog.split(/\r?\n/).filter((line) => line.includes('Refused an unlock request'));
      assert(refused.length === 0, `the PC refused requests:\n${refused.join('\n')}`);
    });
    await check('the passcode appears in no log (PC, server) and no browser message', () => {
      for (const [name, text] of [
        ['PC log file', pcLog],
        ['PC output', thePc.output.join('\n')],
        ['server log', handle.output.join('\n')],
        ['browser console', browserProblems.join('\n')],
      ] as const) {
        assert(!text.includes(PIN) && !text.includes(WRONG_PIN), `the passcode appears in the ${name}`);
      }
    });
    await check('no errors in the browser', () => {
      assert(browserProblems.length === 0, browserProblems.join('\n'));
    });
  } catch (err) {
    if (!(err instanceof Error && err.message.startsWith('Cannot continue'))) {
      log(`  [FAIL] unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      results.push({ name: 'unexpected error', ok: false });
    }
  } finally {
    if (results.some((result) => !result.ok)) {
      if (browserProblems.length) log(`\nBrowser:\n${browserProblems.map((line) => `  ${line}`).join('\n')}`);
      const pcLogFile = path.join(pcData, 'logs', 'agent.log');
      if (existsSync(pcLogFile)) log(`\nPC log (${pcLogFile}):\n${readFileSync(pcLogFile, 'utf8')}`);
      if (server) log(`\nServer log (last 60 lines):\n${server.output.slice(-60).join('\n')}`);
    }
    await browser?.close().catch(() => undefined);
    await pc?.stop();
    if (server) await stopServer(server);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  const failed = results.filter((result) => !result.ok);
  log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `, ${failed.length} FAILED` : ''}.`);
  if (failed.length > 0 || results.length === 0) process.exitCode = 1;
}

await run();
