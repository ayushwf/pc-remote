/**
 * Build-time constants. esbuild replaces the `__PCREMOTE_*__` identifiers (see scripts/build.mjs);
 * under Vitest/tsx they are undefined and the development defaults below apply.
 */
declare const __PCREMOTE_PRODUCTION__: boolean | undefined;
declare const __PCREMOTE_DEFAULT_SERVER_URL__: string | undefined;
declare const __PCREMOTE_VERSION__: string | undefined;

export const IS_PRODUCTION_BUILD: boolean =
  typeof __PCREMOTE_PRODUCTION__ !== 'undefined' ? __PCREMOTE_PRODUCTION__ : false;

export const DEFAULT_SERVER_URL: string =
  typeof __PCREMOTE_DEFAULT_SERVER_URL__ !== 'undefined' ? __PCREMOTE_DEFAULT_SERVER_URL__ : 'http://localhost:8080';

export const AGENT_VERSION: string = typeof __PCREMOTE_VERSION__ !== 'undefined' ? __PCREMOTE_VERSION__ : '1.0.0-dev';

/**
 * Decides whether commands are only logged (dry-run) or really executed.
 *
 * SAFETY: development builds (and tests) are ALWAYS dry-run, whatever the environment says.
 * Only a production build executes real power commands, and even then DRY_RUN=true forces
 * dry-run (useful for staging/demo machines).
 */
export function resolveDryRun(productionBuild: boolean, env: Record<string, string | undefined>): {
  dryRun: boolean;
  note: string | null;
} {
  const requested = env.DRY_RUN?.trim().toLowerCase();
  if (!productionBuild) {
    return {
      dryRun: true,
      note:
        requested === 'false' || requested === '0'
          ? 'DRY_RUN=false is ignored: development builds never execute real commands. Build with `npm run dist` for real execution.'
          : null,
    };
  }
  return { dryRun: requested === 'true' || requested === '1', note: null };
}

/** Validates a user-entered server URL; returns its normalised origin+path or null. */
export function normaliseServerUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/** ws(s):// URL of the agent socket for an http(s):// server URL. */
export function agentSocketUrl(serverUrl: string): string {
  return `${serverUrl.replace(/^http/i, 'ws')}/ws/agent`;
}
