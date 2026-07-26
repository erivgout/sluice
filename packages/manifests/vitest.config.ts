import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'manifests',
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
