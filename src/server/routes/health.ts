import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import { countMessages } from '../db/messages.ts';
import { appliedMigrations } from '../db/migrations.ts';
import { getSearchCreditEstimate } from '../db/settings.ts';
import type { HealthResponse } from '../../shared/health.ts';

export interface ServerDeps {
  config: AppConfig;
  db: AppDatabase;
}

export function registerHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/health', async (): Promise<HealthResponse> => {
    const { config, db } = deps;
    return {
      ok: true,
      service: 'minimi-api',
      db: {
        fts5: db.fts5Available,
        messages: countMessages(db),
        migrations: appliedMigrations(db).length,
        dbPath: db.filePath,
        credits: {
          searchEstimateUsed: getSearchCreditEstimate(db),
        },
      },
      config: {
        modelProvider: config.modelProvider,
        geminiModel: config.geminiModel,
        fallbackReady: config.fallbackReady,
        fallbackUnavailableReason: config.fallbackUnavailableReason,
        searchProvider: config.searchProvider,
        fallbackProvider: config.fallbackProvider,
        freeOnly: config.freeOnly,
        keys: { ...config.keys },
        missingKeys: [...config.missingKeys],
        primaryKeysConfigured: config.primaryKeysConfigured,
      },
    };
  });
}
