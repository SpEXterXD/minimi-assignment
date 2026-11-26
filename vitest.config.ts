import { defineConfig } from 'vitest/config';

// Offline tests only: no network, no credentials. Tests use temporary SQLite
// databases, synthetic environment objects and INJECTED mock fetch
// implementations. tests/setup.offline.ts replaces the global fetch with a
// fail-closed stub so an unintended network attempt fails the test.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'tests/integration/**'],
    environment: 'node',
    setupFiles: ['tests/setup.offline.ts'],
  },
});
