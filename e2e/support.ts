/**
 * Helpers shared by the end-to-end tests (run.ts, browser-unlock.ts): a tiny check framework and
 * the real server, started on a free port with a fresh database.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const SERVER_DIR = process.env.E2E_SERVER_DIR ? path.resolve(process.env.E2E_SERVER_DIR) : path.join(ROOT, 'server');
const SERVER_ARGS = process.env.E2E_SERVER === 'bundle' ? ['dist/index.js'] : ['--import', 'tsx', 'src/index.ts'];

// ----- tiny check framework -------------------------------------------------------------

export interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}
export const results: CheckResult[] = [];

export function log(line = ''): void {
  process.stdout.write(`${line}\n`);
}

export function section(title: string): void {
  log(`\n${title}`);
}

export class CheckFailed extends Error {}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

export function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new CheckFailed(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Runs one check; failures are recorded and the run continues. */
export async function check(name: string, fn: () => Promise<string | undefined | void> | string | undefined | void): Promise<boolean> {
  try {
    const detail = (await fn()) ?? undefined;
    results.push({ name, ok: true, ...(detail ? { detail } : {}) });
    log(`  [ok]   ${name}${detail ? `  (${detail})` : ''}`);
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail });
    log(`  [FAIL] ${name}\n         ${detail}`);
    return false;
  }
}

/** A prerequisite: if it fails, the remaining checks cannot run. */
export async function must<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    const value = await fn();
    results.push({ name, ok: true });
    log(`  [ok]   ${name}`);
    return value;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail });
    log(`  [FAIL] ${name}\n         ${detail}`);
    throw new Error(`Cannot continue: ${name} failed`, { cause: err });
  }
}

// ----- server -----------------------------------------------------------------------------

export async function freePort(): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export function migrate(databaseUrl: string): void {
  const require = createRequire(path.join(SERVER_DIR, 'package.json'));
  const prismaCli = path.join(path.dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl, CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  });
}

export interface ServerHandle {
  child: ChildProcess;
  output: string[];
}

export function startServer(env: Record<string, string>): ServerHandle {
  const output: string[] = [];
  const child = spawn(process.execPath, SERVER_ARGS, {
    cwd: SERVER_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const collect = (chunk: Buffer) => {
    output.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    if (output.length > 50_000) output.splice(0, output.length - 50_000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return { child, output };
}

export async function waitForHealth(baseUrl: string, server: ServerHandle): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error(`The server exited with code ${server.child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await delay(250);
  }
  throw new Error('The server did not become healthy within 60 s');
}

export async function stopServer(server: ServerHandle): Promise<void> {
  if (server.child.exitCode !== null) return;
  const exited = once(server.child, 'exit');
  server.child.kill();
  await Promise.race([exited, delay(5000)]);
}
