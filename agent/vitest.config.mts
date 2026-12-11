import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // SAFETY: the agent never executes real commands in tests (dev builds are always dry-run,
    // and tests inject a mock process runner).
    env: { DRY_RUN: 'true' },
  },
});
