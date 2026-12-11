/**
 * Builds a migrated SQLite "template" database once per test run. Each test copies it to a
 * fresh file, so tests are isolated and never touch the development database.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const TMP_DIR = path.resolve(import.meta.dirname, '.tmp');
export const TEMPLATE_DB = path.join(TMP_DIR, 'template.db');

export default function setup(): () => void {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
  const require = createRequire(import.meta.url);
  const prismaCli = path.join(path.dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, DATABASE_URL: `file:${TEMPLATE_DB}`, CHECKPOINT_DISABLE: '1' },
    stdio: 'pipe',
  });
  return () => rmSync(TMP_DIR, { recursive: true, force: true });
}
