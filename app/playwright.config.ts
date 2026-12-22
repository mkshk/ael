import { defineConfig } from '@playwright/test';

// End-to-end tests drive the built app (pnpm build) through Playwright's Electron support,
// which downloads no browser. One worker: each test starts its own app and engine.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results/output',
});
