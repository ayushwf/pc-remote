/**
 * Bundles the Electron agent with esbuild into dist/.
 *   node scripts/build.mjs               development build (ALWAYS dry-run)
 *   node scripts/build.mjs --production  production build (executes real commands)
 * PCREMOTE_SERVER_URL sets the default server address baked into the build.
 */
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const production = process.argv.includes('--production');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');

const serverUrl = (process.env.PCREMOTE_SERVER_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
if (production && !process.env.PCREMOTE_SERVER_URL) {
  console.warn('[build] PCREMOTE_SERVER_URL is not set: the installer will default to http://localhost:8080.');
  console.warn('[build] Users can change it in the app, but set it to your public https:// server for real releases.');
}

const define = {
  __PCREMOTE_PRODUCTION__: JSON.stringify(production),
  __PCREMOTE_DEFAULT_SERVER_URL__: JSON.stringify(serverUrl),
  __PCREMOTE_VERSION__: JSON.stringify(production ? pkg.version : `${pkg.version}-dev`),
  'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
};

const common = {
  bundle: true,
  define,
  sourcemap: production ? false : 'linked',
  minify: production,
  legalComments: 'none',
  logLevel: 'warning',
};

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// The passcode worker (argon2id off the main thread) is bundled first and embedded as a string, so
// it runs with `new Worker(source, { eval: true })` and needs no separate file inside app.asar.
const workerBuild = await build({
  ...common,
  entryPoints: [path.join(root, 'src/core/argon2Worker.ts')],
  outfile: path.join(dist, 'argon2Worker.js'), // not written: embedded below
  write: false,
  sourcemap: false,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
});
const workerSource = workerBuild.outputFiles.find((file) => file.path.endsWith('.js'))?.text;
if (!workerSource) throw new Error('[build] the passcode worker bundle is missing');

await Promise.all([
  // Main process (Node.js + Electron APIs).
  build({
    ...common,
    entryPoints: [path.join(root, 'src/main/main.ts')],
    outfile: path.join(dist, 'main.js'),
    define: { ...define, __PCREMOTE_ARGON2_WORKER__: JSON.stringify(workerSource) },
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    // ws optionally uses these native add-ons when installed; it works without them.
    external: ['electron', 'bufferutil', 'utf-8-validate'],
  }),
  // Preload scripts (sandboxed: only the "electron" module is available).
  build({
    ...common,
    entryPoints: ['preload', 'noticePreload', 'messagePreload', 'findPreload'].map((name) => path.join(root, `src/preload/${name}.ts`)),
    outdir: path.join(dist, 'preload'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  }),
  // Renderer pages (browser code, no Node.js).
  build({
    ...common,
    entryPoints: ['app', 'notice', 'message', 'find'].map((name) => path.join(root, `src/renderer/${name}.ts`)),
    outdir: path.join(dist, 'renderer'),
    platform: 'browser',
    format: 'iife',
    target: 'chrome130',
  }),
]);

for (const file of ['index.html', 'notice.html', 'message.html', 'find.html', 'styles.css']) {
  await cp(path.join(root, 'src/renderer', file), path.join(dist, 'renderer', file));
}
await cp(path.join(root, 'assets'), path.join(dist, 'assets'), { recursive: true });

// Inter (variable weight), bundled so the windows never load fonts from the network.
const fontDir = path.join(path.dirname(fileURLToPath(import.meta.resolve('@fontsource-variable/inter/package.json'))), 'files');
await mkdir(path.join(dist, 'renderer', 'fonts'), { recursive: true });
for (const subset of ['latin', 'latin-ext']) {
  const file = `inter-${subset}-wght-normal.woff2`;
  await cp(path.join(fontDir, file), path.join(dist, 'renderer', 'fonts', file));
}

console.log(
  `[build] agent ${production ? 'PRODUCTION (real commands)' : 'development (dry-run only)'} build written to dist/ (server ${serverUrl})`,
);
