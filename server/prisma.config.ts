/**
 * Prisma CLI configuration.
 *
 * The database provider cannot be switched at runtime in Prisma, so we keep two schemas:
 *   - prisma/schema.prisma           (SQLite, local development and tests)
 *   - prisma/postgres/schema.prisma  (PostgreSQL, production)
 * and pick one based on the DATABASE_URL scheme. Every Prisma CLI command
 * (generate, migrate deploy, migrate dev, studio) therefore "just works" for both.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not load .env files by itself. Values already in the environment win.
for (const candidate of ['.env', '../.env']) {
  if (existsSync(candidate)) {
    const parsed = parseEnv(readFileSync(candidate, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
    break;
  }
}

const rawUrl = process.env.DATABASE_URL ?? 'file:./dev.db';
const isPostgres = /^postgres(ql)?:\/\//i.test(rawUrl);

// Resolve relative SQLite paths against this directory so the CLI and the server agree.
const url =
  !isPostgres && rawUrl.startsWith('file:') && !path.isAbsolute(rawUrl.slice('file:'.length))
    ? `file:${path.resolve(import.meta.dirname, rawUrl.slice('file:'.length))}`
    : rawUrl;

export default defineConfig({
  schema: isPostgres ? 'prisma/postgres/schema.prisma' : 'prisma/schema.prisma',
  migrations: {
    path: isPostgres ? 'prisma/postgres/migrations' : 'prisma/migrations',
  },
  datasource: { url },
});
