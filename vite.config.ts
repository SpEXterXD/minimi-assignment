import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { describeEnvLoadFailure, isMissingFileError } from './src/shared/env-file.ts';
import { isSupportedLoopbackHost, originFor } from './src/shared/net.ts';

// Load the local .env (non-secret local server settings: HOST/PORT/API_PORT) so
// the dev UI and the API agree on host and ports. A missing .env is fine; any
// other load failure is reported safely (error code/message only).
try {
  process.loadEnvFile('.env');
} catch (error) {
  if (!isMissingFileError(error)) {
    console.warn(`Could not load .env (${describeEnvLoadFailure(error)}). Continuing with defaults.`);
  }
}

// Same loopback policy as the API: one HOST value governs both servers, and the
// proxy targets the exact host:port the API binds.
const rawHost = process.env.HOST?.trim() || '127.0.0.1';
if (!isSupportedLoopbackHost(rawHost)) {
  throw new Error(
    `Unsupported HOST "${rawHost}". Supported loopback hosts: 127.0.0.1, localhost, ::1.`,
  );
}
const host = rawHost;
const webPort = Number(process.env.PORT ?? 3000);
const apiPort = Number(process.env.API_PORT ?? 3001);

// Loopback-only dev server; /api requests proxy to the API. No CORS.
export default defineConfig({
  plugins: [react()],
  server: {
    host,
    port: webPort,
    strictPort: true,
    proxy: {
      '/api': {
        target: originFor(host, apiPort),
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist/client',
  },
});
