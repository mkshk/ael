import { defineConfig } from '@playwright/test';

const ci = !!process.env.CI;

// End-to-end tests drive the built app (pnpm build) through Playwright's Electron support,
// which downloads no browser. One worker: each test starts its own app and engine.
//
// On CI a failed test runs once more. A test that passes only then is "flaky": the list says so,
// and the github reporter leaves its first failure on the run as an error annotation (with the
// app's logs in the test's folder of the uploaded test-results), so a retry never hides one.
// Why: on the Intel macOS runner the whole E2E step is about 4 times slower than on Linux, with
// stalls of tens of seconds, and tests ran out of time now and then (CONTRIBUTING.md, "App tests").
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: ci ? 1 : 0,
  reporter: ci ? [['list'], ['github']] : [['list']],
  outputDir: 'test-results/output',
});
