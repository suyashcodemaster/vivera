import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.local.jsonc' },
    }),
  ],
  test: {
    include: ['tests/worker/**/*.test.ts'],
    globals: false,
  },
});
