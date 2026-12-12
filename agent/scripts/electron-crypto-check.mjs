/**
 * Runs test/electron/cryptoCheck.ts inside the real Electron runtime: once as Electron's Node
 * (ELECTRON_RUN_AS_NODE) and once as an Electron main process, like the PC app.
 *   node scripts/electron-crypto-check.mjs          both Electron runs (CI on Windows)
 *   node scripts/electron-crypto-check.mjs --node   plain Node instead (quick local look)
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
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

/** Runs the check once; resolves to its report (null if it did not finish). */
async function runOnce(label, command, args, env) {
  console.log(`\n== ${label} ==`);
  const reportFile = path.join(out, `report-${label.replace(/\W+/g, '-')}.json`);
  await rm(reportFile, { force: true });
  const code = await new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, PCREMOTE_CHECK_REPORT: reportFile }, windowsHide: true });
    child.stdout.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    const timer = setTimeout(() => {
      console.error(`${label}: timed out`);
      child.kill();
    }, 180_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      console.error(`${label}: could not start (${error.message})`);
      resolve(1);
    });
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode ?? 1);
    });
  });
  const report = await readFile(reportFile, 'utf8').then(JSON.parse, () => null);
  if (!report) console.error(`${label}: no report was written (exit code ${code})`);
  else if (code !== 0) console.error(`${label}: exit code ${code}`);
  return code === 0 ? report : null;
}

let failed = 0;
const fail = (message) => {
  console.error(message);
  failed += 1;
};
if (process.argv.includes('--node')) {
  if (!(await runOnce('plain Node', process.execPath, [checkFile], process.env))) fail('plain Node: FAILED');
} else {
  // From Node, the electron package exports the path of the Electron binary.
  const electron = (await import('electron')).default;
  const asNode = await runOnce('Electron, as Node (ELECTRON_RUN_AS_NODE)', electron, [checkFile], { ...process.env, ELECTRON_RUN_AS_NODE: '1' });
  if (!asNode?.electron) fail('Electron as Node: FAILED (or not run by Electron)');
  // ELECTRON_RUN_AS_NODE must be absent (even an empty value switches Node mode on).
  const mainEnv = { ...process.env };
  delete mainEnv.ELECTRON_RUN_AS_NODE;
  const asMain = await runOnce('Electron main process', electron, [checkFile, '--disable-gpu'], mainEnv);
  if (!asMain?.electron || asMain.processType !== 'browser') {
    fail(`Electron main process: FAILED (ran as ${asMain?.processType ?? 'nothing'}, not as a main process)`);
  }
}
console.log(failed ? `\n${failed} run(s) FAILED` : '\nAll runs passed.');
process.exitCode = failed ? 1 : 0;
