import { defineConfig } from 'vitest/config';

/**
 * REAL loopback HTTP integration tests. These contact ONLY a test-owned local
 * listener (ephemeral 127.0.0.1 port) with injected model/search fixtures —
 * no external API is reachable or called. Run separately from the offline unit
 * suite via `npm run test:http`; the offline fetch boundary does NOT apply
 * here because local sockets are the system under test.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
  },
});
