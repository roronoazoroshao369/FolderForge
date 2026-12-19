import { defineConfig } from 'vitest/config';

// The disposable CI runner owns HOME, credentials and tunnel policy. Do not
// extend vitest.config.ts: its tests/setup.ts replaces HOME and relaxes auth.
export default defineConfig({
  test: {
    // A missing or empty suite is a failed proof, not a green run.
    include: ['tests/integration/godot-managed-sdk-live.test.ts'],
    maxWorkers: 1,
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
