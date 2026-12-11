/**
 * Regenerates prisma/postgres/schema.prisma from prisma/schema.prisma.
 *
 * After changing the schema:
 *   1. npm run db:migrate:dev -- --name <change>      (creates the SQLite migration)
 *   2. npm run db:sync-postgres                        (updates the PostgreSQL schema)
 *   3. Create the matching PostgreSQL migration, e.g.
 *      npx prisma migrate diff --from-schema <old> --to-schema prisma/postgres/schema.prisma --script
 *      (see README "Changing the database schema").
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { toPostgresSchema } from './schema-sync.ts';

const serverDir = path.resolve(import.meta.dirname, '..');
const source = readFileSync(path.join(serverDir, 'prisma/schema.prisma'), 'utf8');
const target = path.join(serverDir, 'prisma/postgres/schema.prisma');
mkdirSync(path.dirname(target), { recursive: true });
writeFileSync(target, toPostgresSchema(source));
console.log(`Wrote ${path.relative(process.cwd(), target)}`);
