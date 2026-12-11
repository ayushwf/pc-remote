import path from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';

export type Db = PrismaClient;

export function isPostgresUrl(url: string): boolean {
  return /^postgres(ql)?:\/\//i.test(url);
}

/** Resolves a relative `file:` SQLite URL against `baseDir` (Prisma CLI does the same). */
export function resolveSqliteUrl(url: string, baseDir = process.cwd()): string {
  const file = url.slice('file:'.length);
  if (file === ':memory:' || path.isAbsolute(file)) return url;
  return `file:${path.resolve(baseDir, file)}`;
}

/**
 * Creates a Prisma client with the driver adapter matching DATABASE_URL.
 * The generated client must have been produced for the same provider
 * (`npm run db:generate` picks the schema from DATABASE_URL).
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  if (isPostgresUrl(databaseUrl)) {
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }
  if (databaseUrl.startsWith('file:')) {
    // `timeout` is SQLite's busy timeout: wait for locks instead of failing immediately.
    const adapter = new PrismaBetterSqlite3({ url: resolveSqliteUrl(databaseUrl), timeout: 10_000 });
    return new PrismaClient({ adapter });
  }
  throw new Error('DATABASE_URL must start with "file:" (SQLite) or "postgres://" / "postgresql://"');
}

/** Connects and applies per-connection settings. Throws a clear error on provider mismatch. */
export async function connectDb(db: PrismaClient, databaseUrl: string): Promise<void> {
  await db.$connect();
  if (!isPostgresUrl(databaseUrl)) {
    // WAL lets readers proceed while a write is in progress.
    await db.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
    await db.$queryRawUnsafe('PRAGMA foreign_keys = ON;');
  }
}
