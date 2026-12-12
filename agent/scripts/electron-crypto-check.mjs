/**
 * Runs test/electron/cryptoCheck.ts inside the real Electron runtime: once as Electron's Node
 * (ELECTRON_RUN_AS_NODE) and once as an Electron main process, like the PC app.
 *   node scripts/electron-crypto-check.mjs          both Electron runs (CI on Windows)
 *   node scripts/electron-crypto-check.mjs --node   plain Node instead (quick local look)
 */
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.check');
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'warning' };

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
// The same worker bundle scripts/build.mjs embeds in the app.
const worker = await build({
  ...common,
  entryPoints: [path.join(root, 'src/core/argon2Worker.ts')],
  outfile: path.join(out, 'argon2Worker.js'),
  write: false,
});
const workerSource = worker.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '';
const checkFile = path.join(out, 'crypto-check.js');
await build({
  ...common,
  entryPoints: [path.join(root, 'test/electron/cryptoCheck.ts')],
  outfile: checkFile,
  external: ['electron'],
  define: { __PCREMOTE_ARGON2_WORKER__: JSON.stringify(workerSource) },
});

function runOnce(label, command, args, env) {
  console.log(`\n== ${label} ==`);
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...env }, windowsHide: true });
    const timer = setTimeout(() => {
      console.error(`${label}: timed out`);
      child.kill();
    }, 180_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      console.error(`${label}: could not start (${error.message})`);
      resolve(1);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

let failed = 0;
if (process.argv.includes('--node')) {
  failed += (await runOnce('plain Node', process.execPath, [checkFile], {})) === 0 ? 0 : 1;
} else {
  // From Node, the electron package exports the path of the Electron binary.
  const electron = (await import('electron')).default;
  failed += (await runOnce('Electron, as Node (ELECTRON_RUN_AS_NODE)', electron, [checkFile], { ELECTRON_RUN_AS_NODE: '1' })) === 0 ? 0 : 1;
  failed += (await runOnce('Electron main process', electron, [checkFile, '--disable-gpu'], { ELECTRON_RUN_AS_NODE: '' })) === 0 ? 0 : 1;
}
process.exitCode = failed ? 1 : 0;
