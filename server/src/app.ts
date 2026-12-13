import { existsSync } from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { CLIENT_HEADER } from '@pc-remote/shared';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { AccessTokenService } from './auth/jwt.ts';
import type { AppConfig } from './config.ts';
import type { AppContext } from './context.ts';
import { connectDb, createPrismaClient, type Db } from './db.ts';
import { type Clock, systemClock } from './lib/clock.ts';
import { HttpError } from './lib/errors.ts';
import { agentRoutes } from './routes/agent.ts';
import { authRoutes } from './routes/auth.ts';
import { deviceRoutes } from './routes/devices.ts';
import { metaRoutes } from './routes/meta.ts';
import { pairingRoutes } from './routes/pairing.ts';
import { ActivityService } from './services/activity.ts';
import { AuditService } from './services/audit.ts';
import { AuthService } from './services/auth.ts';
import { CommandService } from './services/commands.ts';
import { UnlockService } from './services/unlock.ts';
import { DeviceService } from './services/devices.ts';
import { PairingService } from './services/pairing.ts';
import { Hub } from './ws/hub.ts';
import { attachWebSockets } from './ws/server.ts';

export interface BuildAppOptions {
  config: AppConfig;
  clock?: Clock;
  /** Inject an existing Prisma client (tests); otherwise one is created from DATABASE_URL. */
  db?: Db;
  logger?: FastifyServerOptions['logger'];
}

function defaultLogger(config: AppConfig): FastifyServerOptions['logger'] {
  return {
    level: config.logLevel,
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    ...(config.prettyLogs
      ? { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } }
      : {}),
  };
}

/** Origins (http + ws variants) the web app is allowed to connect to, for the CSP. */
function connectSources(config: AppConfig): string[] {
  const sources = new Set<string>(["'self'"]);
  for (const origin of [...config.webOrigins, new URL(config.publicWebUrl).origin]) {
    sources.add(origin);
    sources.add(origin.replace(/^http/, 'ws'));
  }
  return [...sources];
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const clock = options.clock ?? systemClock;

  const { trustProxy } = config;
  const app = Fastify({
    logger: options.logger ?? defaultLogger(config),
    // A number means "trust this many proxy hops".
    trustProxy: typeof trustProxy === 'number' ? (_address: string, hop: number) => hop < trustProxy : trustProxy,
    bodyLimit: 64 * 1024,
    // Request ids are generated server-side; never trust a client-provided one.
    requestIdHeader: false,
  });

  const db = options.db ?? createPrismaClient(config.databaseUrl);
  await connectDb(db, config.databaseUrl);

  const hub = new Hub();
  const audit = new AuditService(db, clock, app.log);
  const tokens = new AccessTokenService(config.jwtSecret, config.accessTokenTtlSeconds, clock);
  const activity = new ActivityService(db, clock);
  const commands = new CommandService(db, clock, hub, audit, config, app.log, activity);
  const unlock = new UnlockService(db, hub, audit, clock);
  const devices = new DeviceService(db, clock, hub, audit, commands);
  const pairing = new PairingService(db, clock, hub, audit, devices, config);
  const auth = new AuthService(db, clock, tokens, hub, audit, config);
  const ctx: AppContext = {
    config,
    clock,
    db,
    hub,
    tokens,
    services: { audit, auth, devices, pairing, commands, activity, unlock },
  };
  app.decorate('ctx', ctx);
  app.decorateRequest('userAuth', null);
  app.decorateRequest('agentDevice', null);

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: connectSources(config),
        fontSrc: ["'self'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(config.env === 'production' ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    hsts: config.env === 'production' ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  });

  await app.register(fastifyCors, {
    origin: config.webOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['content-type', 'authorization', CLIENT_HEADER],
    // The phone app reads the server's clock from it (a web app on another origin needs this).
    exposedHeaders: ['date'],
    maxAge: 600,
  });

  await app.register(fastifyCookie);

  await app.register(fastifyRateLimit, {
    global: true,
    max: config.rateLimits.general.max,
    timeWindow: config.rateLimits.general.windowMs,
    // Static files (the web app) are not rate limited; every API route is.
    allowList: (request) => !request.url.startsWith('/api/'),
    errorResponseBuilder: (_request, context) =>
      new HttpError(429, 'rate_limited', `Too many requests. Try again in ${context.after}.`),
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof HttpError) {
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } });
    }
    const status = error.statusCode ?? 500;
    if (status === 413) {
      return reply.code(413).send({ error: { code: 'payload_too_large', message: 'Request body is too large' } });
    }
    if (status === 429) {
      return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many requests' } });
    }
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'bad_request', message: error.message } });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong' } });
  });

  // API answers are private and live, never to be cached (the phone app also reads the server's
  // clock from their Date header). A route may still set its own cache-control.
  app.addHook('onRequest', (request, reply, done) => {
    if (request.url.startsWith('/api/')) void reply.header('cache-control', 'no-store');
    done();
  });

  await app.register(metaRoutes);
  await app.register(authRoutes);
  await app.register(deviceRoutes);
  await app.register(pairingRoutes);
  await app.register(agentRoutes);

  const indexHtml = path.join(config.webDistDir, 'index.html');
  const serveWeb = config.serveWeb && existsSync(indexHtml);
  if (config.serveWeb && !serveWeb) {
    app.log.warn({ webDistDir: config.webDistDir }, 'SERVE_WEB is enabled but no web build was found');
  }
  if (serveWeb) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        // Vite fingerprints files under /assets, so they can be cached forever.
        const immutable = /[\\/]assets[\\/]/.test(filePath);
        void reply.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const isApi = request.url.startsWith('/api/') || request.url.startsWith('/ws/');
    if (serveWeb && request.method === 'GET' && !isApi) {
      // Single-page app: unknown paths render index.html and the client router takes over.
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
  });

  attachWebSockets(app);

  commands.start();
  app.addHook('onClose', async () => {
    commands.stop();
    if (!options.db) await db.$disconnect();
  });

  return app;
}
