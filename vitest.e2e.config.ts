import { defineConfig } from 'vitest/config';

// `npm run test:e2e`: the end-to-end suite against a real Flagsmith in Docker.
// The regular `npm test` never picks these up (they end in .e2e.ts).
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.e2e.ts'],
    globalSetup: ['test/e2e/global-setup.ts'],
    testTimeout: 180_000,
    hookTimeout: 900_000,
    // One Flagsmith, shared state: files run one at a time.
    fileParallelism: false,
  },
});
