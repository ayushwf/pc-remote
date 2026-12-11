/**
 * Derives the PostgreSQL Prisma schema from the SQLite source-of-truth schema.
 * Only the datasource provider and the generator output path differ.
 */
export const POSTGRES_HEADER =
  '// GENERATED FILE - DO NOT EDIT.\n' +
  '// Source: prisma/schema.prisma. Regenerate with `npm run db:sync-postgres`.\n\n';

export function toPostgresSchema(sqliteSchema: string): string {
  const normalized = sqliteSchema.replace(/\r\n/g, '\n');
  const withProvider = normalized.replace(
    /(datasource\s+db\s*\{[^}]*?provider\s*=\s*)"sqlite"/,
    '$1"postgresql"',
  );
  if (withProvider === normalized) {
    throw new Error('Could not find `provider = "sqlite"` in the datasource block');
  }
  // The postgres schema lives one directory deeper (prisma/postgres/).
  const withOutput = withProvider.replace(
    /output\s*=\s*"\.\.\/src\/generated\/prisma"/,
    'output   = "../../src/generated/prisma"',
  );
  if (withOutput === withProvider) {
    throw new Error('Could not find the generator output path');
  }
  return POSTGRES_HEADER + withOutput;
}
