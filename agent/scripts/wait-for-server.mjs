/** Used by `npm run dev`: waits until the local server answers before starting Electron. */
const url = `${(process.env.PCREMOTE_SERVER_URL ?? 'http://localhost:8080').replace(/\/+$/, '')}/api/health`;
const deadline = Date.now() + 120_000;

while (Date.now() < deadline) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (response.ok) process.exit(0);
  } catch {
    // not up yet
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
console.warn(`[agent] ${url} did not respond within 2 minutes; starting anyway.`);
