import { buildApp } from './app.ts';
import { ConfigError, loadConfig, loadEnvFile } from './config.ts';

async function main(): Promise<void> {
  loadEnvFile();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const app = await buildApp({ config });
  if (config.env !== 'production' && config.jwtSecret.startsWith('dev-only')) {
    app.log.warn('Using the built-in development JWT secret. Set JWT_SECRET before deploying.');
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    app
      .close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        app.log.error({ err }, 'error during shutdown');
        process.exit(1);
      });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { webOrigins: config.webOrigins, publicWebUrl: config.publicWebUrl, serveWeb: config.serveWeb },
    'PC Remote server ready',
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
