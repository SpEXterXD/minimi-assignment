import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.ts';
import type { AppDatabase } from './db/database.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerChatRoutes } from './routes/chat.ts';
import type { TurnRunner } from './turn/runner.ts';

export interface ServerDeps {
  config: AppConfig;
  db: AppDatabase;
  runner: TurnRunner;
}

/**
 * Build the Fastify API server. Bound to loopback only by the caller; no CORS
 * is configured (the dev UI reaches it through Vite's /api proxy, and write
 * routes validate the browser Origin against the loopback UI origins).
 */
export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' } });
  registerHealthRoutes(app, deps);
  registerChatRoutes(app, deps);
  return app;
}
