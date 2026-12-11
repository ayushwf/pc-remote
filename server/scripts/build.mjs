// Bundles the server into dist/index.js for production (`npm run build`, Dockerfile).
// Our TypeScript (src/, the generated Prisma client and the @pc-remote/shared workspace
// package) is bundled; npm dependencies stay external and are loaded from node_modules.
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((name) => name !== '@pc-remote/shared');

rmSync(new URL('../dist', import.meta.url), { recursive: true, force: true });

await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  legalComments: 'none',
  external: [...external, ...external.map((name) => `${name}/*`)],
  // Lets any bundled CommonJS code call require() inside the ES module output.
  banner: {
    js: "import { createRequire as __pcrCreateRequire } from 'node:module'; const require = __pcrCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
