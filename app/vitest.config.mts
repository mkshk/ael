import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    // The Intel macOS runners are many times slower at file work than a developer's machine: tests that write
    // many small files passed 5 s there (main's CI on 106cae6, PR #25). Locally the default stays, so a test
    // that grows slow is noticed.
    testTimeout: process.env.CI ? 20_000 : 5_000,
  },
});
