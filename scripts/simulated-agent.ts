/**
 * A simulated PC, for trying PC Remote locally without installing the desktop app.
 *
 * It runs the real agent core (sign-in, registration, WebSocket connection, command executor)
 * in DRY-RUN mode with a process runner that refuses to start anything, so no command ever
 * touches this computer: shutdown, restart, lock and so on are only logged.
 *
 *   npm run agent:sim -- --email demo@pc-remote.test --password "demo password 123" --signup
 *   npm run agent:sim -- --email you@example.com            (asks for nothing; reads PCREMOTE_PASSWORD)
 *
 * Options: --server <url> (default http://localhost:8080), --name <PC name>, --signup,
 *          --passcode <4-8 digits> (a newly paired PC needs one before it accepts commands),
 *          --tabs (let the phone view the simulated browser tabs; needs --passcode).
 * It prints a 6-digit pairing code to enter in the phone app, then stays online until Ctrl+C.
 */
import os from 'node:os';
import { parseArgs } from 'node:util';
import type { Platform } from '@pc-remote/shared';
import { AgentService } from '../agent/src/core/agentService.ts';
import { MemoryCredentialStore } from '../agent/src/core/credentials.ts';
import { consoleSink, createLogger } from '../agent/src/core/logger.ts';
import type { AgentUi, ProcessRunner, ScreenCapture } from '../agent/src/core/types.ts';

const { values } = parseArgs({
  options: {
    server: { type: 'string', default: 'http://localhost:8080' },
    email: { type: 'string' },
    password: { type: 'string' },
    name: { type: 'string', default: 'Simulated PC' },
    signup: { type: 'boolean', default: false },
    passcode: { type: 'string' },
    tabs: { type: 'boolean', default: false },
  },
});

const email = values.email;
const password = values.password ?? process.env.PCREMOTE_PASSWORD;
if (!email || !password) {
  console.error('Usage: npm run agent:sim -- --email <email> --password <password> [--signup] [--name <name>] [--server <url>]');
  console.error('       (the password can also come from the PCREMOTE_PASSWORD environment variable)');
  process.exit(2);
}

const logger = createLogger([consoleSink('[sim-pc]')], 'info');

/** Never starts a process: the simulated PC has no access to this machine. */
const runner: ProcessRunner = {
  run(file) {
    return Promise.reject(Object.assign(new Error(`simulated PC: not starting ${file}`), { code: 'ENOENT' }));
  },
};

const ui: AgentUi = {
  confirmPowerAction(action, seconds) {
    logger.info(`(simulated) the 10-second "${action}" notice would show for ${seconds} s; nobody cancels it`);
    return Promise.resolve(true);
  },
  showMessage(text) {
    logger.info(`(simulated) message shown on screen: ${JSON.stringify(text)}`);
    return Promise.resolve();
  },
  captureScreen(): Promise<ScreenCapture> {
    return Promise.reject(new Error('The simulated PC has no screen'));
  },
  notify(title, body) {
    logger.info(`(simulated) notification: ${title}: ${body}`);
  },
  findPc(seconds) {
    logger.info(`(simulated) Find my PC: the alert would play for ${seconds} s; "Found it" is pressed after 2 s`);
    return new Promise((resolve) => setTimeout(() => resolve('found'), 2000));
  },
  writeClipboard(text) {
    logger.info(`(simulated) ${text.length} characters would be copied to the clipboard`);
    return Promise.resolve();
  },
  setKeepAwake(enabled) {
    logger.info(`(simulated) keep awake ${enabled ? 'on' : 'off'}`);
  },
};

const platform: Platform = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
const agent = new AgentService({
  platform,
  agentVersion: '2.0.1-sim',
  dryRun: true,
  dryRunNote: 'Simulated PC (scripts/simulated-agent.ts)',
  serverUrl: values.server,
  credentials: new MemoryCredentialStore(),
  ui,
  logger,
  runner,
  hostname: `SIM-${os.hostname()}`.slice(0, 64),
  onPaired: (name) => logger.info(`Paired ✓ — "${name}" can now be controlled from the phone app.`),
});

async function main(): Promise<void> {
  await agent.init();
  // A start-up and sign-in for the activity timeline, like the desktop app records them.
  agent.recordActivity('boot', Date.now() - os.uptime() * 1000);
  agent.recordActivity('sign_in');
  await agent.authenticate({
    mode: values.signup ? 'signup' : 'login',
    email: email ?? '',
    password: password ?? '',
    confirmPassword: password,
  });
  await agent.register(values.name);
  if (values.passcode) {
    await agent.setPasscode(values.passcode);
    logger.info(`Passcode set (security code ${agent.snapshot().securityCode ?? '?'}); the phone asks for it before controlling this PC`);
    if (values.tabs) {
      agent.setTabsSharing(true);
      logger.info('Browser tabs: the phone may view the (simulated) open tabs');
    }
  } else {
    logger.info('No --passcode given: once paired, this PC refuses commands until a passcode is set');
  }
  const pairing = await agent.createPairingCode();
  logger.info(`Pairing code: ${pairing.code.slice(0, 3)} ${pairing.code.slice(3)} (valid ${Math.round(pairing.ttlSeconds / 60)} min)`);
  logger.info(`Open ${pairing.webUrl}/pair on the phone and enter the code, or open ${pairing.pairUrl}`);
  logger.info('Dry run: every command is only logged. Press Ctrl+C to stop.');
}

const stop = () => {
  void agent.dispose().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

main().catch((err: unknown) => {
  console.error(`Simulated PC failed: ${err instanceof Error ? err.message : String(err)}`);
  void agent.dispose().finally(() => process.exit(1));
});
