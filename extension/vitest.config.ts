import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Only `lib/` is tested here. Those modules are deliberately free of `browser.*`
 * so they run in plain Node — the entrypoints are the thin layer that binds them
 * to browser APIs, and testing that layer means mocking the whole extension
 * runtime for very little return.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
    },
  },
  test: {
    name: 'extension',
    include: ['lib/**/*.test.ts'],
    environment: 'node',
  },
});
