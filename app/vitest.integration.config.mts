import { defineConfig } from 'vitest/config';

// Real downloads and services (tests/integration): run only when asked, see provision.test.ts.
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
  },
});
