/**
 * The PC in the browser-unlock test (e2e/browser-unlock.ts).
 *
 * In a real Electron main process it runs the PC app's own AgentService, built by
 * createAppService (src/main/appService.ts) exactly like the installed app builds it: device
 * token and passcode file encrypted with the OS key store in a user-data folder, argon2id in the
 * bundled worker thread, and the app's unlock handling. With `--node` (a quick local run where
 * Electron cannot start) it runs in plain Node with in-memory stores instead.
 *
 * SAFETY: DRY RUN, and its process runner refuses to start any program at all.
 *
 * It signs in at PCREMOTE_TEST_SERVER with PCREMOTE_TEST_EMAIL / PCREMOTE_TEST_PASSWORD,
 * registers and reports to the test on stdout, one "@@pc {json}" line per step:
 *   ready     { deviceId, code, ... }   a pairing code for the phone
 *   paired                              the phone paired this PC
 *   passcode  { securityCode }          PCREMOTE_TEST_PIN is now this PC's passcode
 * It stops when the file "stop" appears in PCREMOTE_TEST_DATA. PCREMOTE_TEST_CLOCK_SKEW_MS gives this
 * "PC" a wrong clock (e.g. a wrong time zone), as many real PCs have.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app } from 'electron';
import { AgentService, type AgentSnapshot } from '../../src/core/agentService.ts';
import { MemoryCredentialStore } from '../../src/core/credentials.ts';
import { consoleSink, createLogger } from '../../src/core/logger.ts';
import { MemoryPasscodeStore } from '../../src/core/passcode.ts';
import { createWorkerHasher } from '../../src/core/passcodeWorker.ts';
import { currentPlatform } from '../../src/core/platform/index.ts';
import { MemoryStateStore } from '../../src/core/stateStore.ts';
import type { AgentUi, ProcessRunner } from '../../src/core/types.ts';
import { createAppService } from '../../src/main/appService.ts';
import { fileSink } from '../../src/main/fileLog.ts';

/** The bundled passcode worker, as embedded in the app (see scripts/build.mjs). */
declare const __PCREMOTE_ARGON2_WORKER__: string;

const inElectron = Boolean(process.versions.electron) && process.type === 'browser';

// A wrong system clock on this PC, set by the test before anything reads the time.
const clockSkew = Number(process.env.PCREMOTE_TEST_CLOCK_SKEW_MS ?? 0);
if (clockSkew) {
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() + clockSkew;
}

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function report(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(`@@pc ${JSON.stringify({ event, ...data })}\n`);
}

function waitFor(service: AgentService, ready: (snapshot: AgentSnapshot) => boolean, ms: number, what: string): Promise<void> {
  if (ready(service.snapshot())) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out after ${ms / 1000} s waiting for ${what}`));
    }, ms);
    const unsubscribe = service.subscribe((snapshot) => {
      if (!ready(snapshot)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
  });
}

async function run(): Promise<void> {
  const dataDir = setting('PCREMOTE_TEST_DATA');
  const serverUrl = setting('PCREMOTE_TEST_SERVER');
  const logFile = path.join(dataDir, 'logs', 'agent.log');
  // The app's own log file format and place (user data/logs/agent.log).
  const logger = createLogger([consoleSink('[pc]'), fileSink(logFile)], 'debug');
  const platform = currentPlatform() ?? 'linux';
  const ui: AgentUi = {
    confirmPowerAction: () => Promise.resolve(false),
    showMessage: () => Promise.resolve(),
    captureScreen: () => Promise.reject(new Error('There is no screen in this test.')),
    notify: (title, body) => logger.info(`(notification) ${title}: ${body}`),
  };
  const runner: ProcessRunner = {
    run: (file) => Promise.reject(Object.assign(new Error(`test PC: not starting ${file}`), { code: 'ENOENT' })),
  };

  const service = inElectron
    ? createAppService({
        userData: dataDir,
        platform,
        dryRun: true,
        dryRunNote: 'Browser-unlock test: commands are only logged.',
        serverUrl,
        ui,
        logger,
        runner,
        argon2Worker: __PCREMOTE_ARGON2_WORKER__,
        paused: false,
      })
    : new AgentService({
        platform,
        agentVersion: 'browser-unlock-test',
        dryRun: true,
        serverUrl,
        credentials: new MemoryCredentialStore(),
        ui,
        logger,
        runner,
        stateStore: new MemoryStateStore(),
        passcodeStore: new MemoryPasscodeStore(),
        passcodeHasher: createWorkerHasher(__PCREMOTE_ARGON2_WORKER__),
      });

  await service.init();
  await service.authenticate({ mode: 'login', email: setting('PCREMOTE_TEST_EMAIL'), password: setting('PCREMOTE_TEST_PASSWORD') });
  await service.register('Unlock test PC');
  await waitFor(service, (snapshot) => snapshot.connection === 'online', 30_000, 'the PC to connect to the server');
  const { code } = await service.createPairingCode();
  report('ready', {
    deviceId: service.snapshot().deviceId,
    code,
    logFile,
    processType: process.type ?? 'node',
    electron: process.versions.electron ?? null,
    passcodeFile: inElectron ? existsSync(path.join(dataDir, 'passcode.bin')) || existsSync(path.join(dataDir, 'passcode.json')) : null,
  });
  await waitFor(service, (snapshot) => snapshot.paired, 120_000, 'the phone to pair this PC');
  report('paired');
  await service.setPasscode(setting('PCREMOTE_TEST_PIN'));
  report('passcode', { securityCode: service.snapshot().securityCode });

  const stopFile = path.join(dataDir, 'stop');
  const deadline = Date.now() + 15 * 60_000;
  while (!existsSync(stopFile) && Date.now() < deadline) await delay(250);
  await service.dispose();
}

function fail(error: unknown): number {
  process.stderr.write(`[pc] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  return 1;
}

if (inElectron) {
  // A real Electron main process, like the PC app's; its own user-data folder.
  app.setPath('userData', setting('PCREMOTE_TEST_DATA'));
  app.disableHardwareAcceleration();
  void app
    .whenReady()
    .then(run)
    .then(
      () => app.exit(0),
      (error: unknown) => app.exit(fail(error)),
    );
} else {
  void run().then(
    () => process.exit(0),
    (error: unknown) => process.exit(fail(error)),
  );
}
