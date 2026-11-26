import { loadConfig, loadEnvFileSafe, type AppConfig } from './config.ts';
import { AppDatabase } from './db/database.ts';
import { assertFts5 } from './db/fts.ts';
import { runMigrations } from './db/migrations.ts';
import { LOCAL_OWNER_ID } from './owner.ts';
import { buildServer } from './app.ts';
import { GeminiOpenAITransport } from '../providers/gemini-openai.ts';
import { GroqOpenAITransport } from '../providers/groq-openai.ts';
import { TavilySearchExecutor } from './search/tavily.ts';
import { TurnRunner } from './turn/runner.ts';
import { failAbandonedRuns } from './db/runs.ts';
import { systemClock } from './clock.ts';

function readKey(name: string): string {
  // Keys are read once at startup and never logged.
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

function buildRunner(config: AppConfig, db: AppDatabase): TurnRunner {
  const geminiApiKey = readKey('GEMINI_API_KEY');
  const tavilyApiKey = readKey('TAVILY_API_KEY');
  const groqApiKey = readKey('GROQ_API_KEY');
  return new TurnRunner({
    // Factories: the runner only constructs transports when the
    // corresponding key is configured, before any dispatch.
    provider: () =>
      new GeminiOpenAITransport({
        apiKey: geminiApiKey,
        model: config.geminiModel,
        freeOnly: config.freeOnly,
      }),
    search: () => new TavilySearchExecutor(tavilyApiKey),
    db,
    clock: systemClock,
    keys: { gemini: config.keys.gemini, tavily: config.keys.tavily },
    model: config.geminiModel,
    maxModelAttempts: config.maxModelAttempts,
    maxSearchQueries: config.maxSearchQueries,
    searchConcurrency: config.searchConcurrency,
    turnDeadlineMs: config.turnDeadlineMs,
    maxProviderRetryWaitMs: config.maxProviderRetryWaitMs,
    // Optional independent free fallback (Slice 6 Phase 3): admitted only
    // when FALLBACK_PROVIDER=groq AND the key is present AND the model is on
    // the verified allowlist (config.fallbackReady). Default OFF.
    ...(config.fallbackReady
      ? {
          fallback: {
            provider: () =>
              new GroqOpenAITransport({ apiKey: groqApiKey, model: config.groqModel }),
            model: config.groqModel,
            inputBudgetChars: config.fallbackInputBudgetChars,
          },
        }
      : {}),
    // Whole-request INPUT budget in characters — a conservative proxy for the
    // brief's "approximately 6k input tokens" (~4 chars/token). It is an
    // application cap, NOT a verified provider quota. Output is governed
    // separately by the per-request max-output-token caps.
    maxContextChars: 24000,
  });
}

async function main(): Promise<void> {
  loadEnvFileSafe();

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let db: AppDatabase;
  try {
    db = new AppDatabase(config.dbPath);
    runMigrations(db);
    assertFts5(db);
    // A shutdown must never let an abandoned run revive as complete: runs
    // left in transient states are marked failed at startup (Slice 6 Phase 4).
    const swept = failAbandonedRuns(db, 'Interrupted by an application restart; the run never completed.');
    if (swept > 0) {
      console.warn(`Marked ${swept} interrupted run(s) as failed at startup; no abandoned run can commit.`);
    }
  } catch (error) {
    console.error(`Storage error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  const runner = buildRunner(config, db);
  const app = buildServer({ config, db, runner });

  try {
    await app.listen({ host: config.host, port: config.apiPort });
  } catch (error) {
    console.error(`API startup error: ${error instanceof Error ? error.message : String(error)}`);
    db.close();
    process.exitCode = 1;
    return;
  }

  app.log.info(
    `Minimi API listening on http://${config.host}:${config.apiPort} (dev UI: http://127.0.0.1:${config.port})`,
  );
  app.log.info(`SQLite database: ${db.filePath} (local owner: ${LOCAL_OWNER_ID})`);
  if (config.missingKeys.length > 0) {
    app.log.warn(
      `Missing API keys: ${config.missingKeys.join(', ')}. The app is running, but live model and ` +
        'web-search calls are unavailable until keys are configured. See .env.example and README.md.',
    );
  }

  const shutdown = async (): Promise<void> => {
    try {
      await app.close();
    } finally {
      db.close();
    }
    process.exit(0);
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

void main().catch((error) => {
  console.error(`Unexpected startup error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
