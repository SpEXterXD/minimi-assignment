import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/server/db/database.ts';
import { assertFts5 } from '../src/server/db/fts.ts';
import { runMigrations } from '../src/server/db/migrations.ts';
import { loadConfig } from '../src/server/config.ts';
import { buildServer } from '../src/server/app.ts';
import { makeRunner, FixtureModelProvider } from './helpers.ts';
import { HealthResponseSchema } from '../src/shared/health.ts';

let workDir: string;
let db: AppDatabase;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-health-test-'));
  db = new AppDatabase(join(workDir, 'test.sqlite'));
  runMigrations(db);
  assertFts5(db);
});

afterEach(() => {
  db.close();
  rmSync(workDir, { recursive: true, force: true });
});

describe('GET /api/health', () => {
  it('returns a payload matching the shared contract, without leaking secrets', async () => {
    const config = loadConfig({
      GEMINI_API_KEY: 'test-gemini-secret',
      TAVILY_API_KEY: 'test-tavily-secret',
    });
    const app = buildServer({ config, db, runner: makeRunner(db, { provider: new FixtureModelProvider([]), keys: { gemini: false, tavily: false } }) });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/health' });
      expect(response.statusCode).toBe(200);

      const parsed = HealthResponseSchema.parse(response.json());
      expect(parsed.ok).toBe(true);
      expect(parsed.service).toBe('minimi-api');
      expect(parsed.db.fts5).toBe(true);
      expect(parsed.db.migrations).toBe(2);
      expect(parsed.db.messages).toBe(0);
      expect(parsed.config.keys).toEqual({ gemini: true, tavily: true, groq: false });
      expect(parsed.config.primaryKeysConfigured).toBe(true);
      expect(parsed.config.missingKeys).toEqual([]);
      // The secret values must never appear anywhere in the response body.
      expect(response.body).not.toContain('test-gemini-secret');
      expect(response.body).not.toContain('test-tavily-secret');
    } finally {
      await app.close();
    }
  });

  it('reports missing keys honestly when no credentials are configured', async () => {
    const config = loadConfig({});
    const app = buildServer({ config, db, runner: makeRunner(db, { provider: new FixtureModelProvider([]), keys: { gemini: false, tavily: false } }) });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/health' });
      expect(response.statusCode).toBe(200);
      const parsed = HealthResponseSchema.parse(response.json());
      expect(parsed.config.keys).toEqual({ gemini: false, tavily: false, groq: false });
      expect(parsed.config.missingKeys).toEqual(['GEMINI_API_KEY', 'TAVILY_API_KEY']);
      expect(parsed.config.primaryKeysConfigured).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('serves JSON 404s for unknown routes', async () => {
    const config = loadConfig({});
    const app = buildServer({ config, db, runner: makeRunner(db, { provider: new FixtureModelProvider([]), keys: { gemini: false, tavily: false } }) });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
      expect(response.statusCode).toBe(404);
      expect(response.headers['content-type']).toContain('application/json');
    } finally {
      await app.close();
    }
  });
});
