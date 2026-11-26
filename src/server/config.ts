import { z } from 'zod';
import { allowedModelIds, isAllowedModel } from '../providers/model-allowlist.ts';
import { describeEnvLoadFailure, isMissingFileError } from '../shared/env-file.ts';
import { isSupportedLoopbackHost } from '../shared/net.ts';

const SUPPORTED_MODEL_PROVIDERS = ['gemini'] as const;
const SUPPORTED_SEARCH_PROVIDERS = ['tavily'] as const;
const SUPPORTED_FALLBACK_PROVIDERS = ['none', 'groq'] as const;

export type ModelProvider = (typeof SUPPORTED_MODEL_PROVIDERS)[number];
export type SearchProvider = (typeof SUPPORTED_SEARCH_PROVIDERS)[number];
export type FallbackProvider = (typeof SUPPORTED_FALLBACK_PROVIDERS)[number];

/**
 * Application configuration parsed from the environment. Secret values are
 * never stored here — only presence booleans in `keys`.
 */
export interface AppConfig {
  modelProvider: ModelProvider;
  geminiModel: string;
  searchProvider: SearchProvider;
  fallbackProvider: FallbackProvider;
  /** Allowlisted Groq model ID (documented-candidate; live endpoint unverified). */
  groqModel: string;
  /**
   * True only when the fallback route is BOTH requested and ready: requested
   * provider is configured, its key is present and its model is allowlisted.
   * A requested-but-unready route never dispatches; the reason is reported.
   */
  fallbackReady: boolean;
  /** The fallback route's own input budget (application policy, not a quota claim). */
  fallbackInputBudgetChars: number;
  fallbackUnavailableReason: string | null;
  freeOnly: boolean;
  host: string;
  port: number;
  apiPort: number;
  dbPath: string;
  maxSearchQueries: number;
  searchConcurrency: number;
  turnDeadlineMs: number;
  maxModelAttempts: number;
  maxProviderRetryWaitMs: number;
  keys: { gemini: boolean; tavily: boolean; groq: boolean };
  missingKeys: string[];
  primaryKeysConfigured: boolean;
}

const envSchema = z.object({
  MODEL_PROVIDER: z.enum(['gemini']).default('gemini'),
  // Candidate ID documented in .env.example; re-verify before live use (Slice 2).
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  SEARCH_PROVIDER: z.enum(['tavily']).default('tavily'),
  FALLBACK_PROVIDER: z.enum(['none', 'groq']).default('none'),
  // Candidate ID documented in .env.example; admitted only via the verified
  // allowlist below (live endpoint still unverified — no probes were run).
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
  // The fallback route's OWN application input budget in characters — smaller
  // than the primary allowance by policy (Slice 6 review C). An application
  // cap, NOT a claim about provider quotas.
  FALLBACK_INPUT_BUDGET_CHARS: boundedIntEnv(2000, 24000).default(12000),
  FREE_ONLY: booleanEnv(true),
  HOST: z
    .preprocess(
      (value) =>
        value === undefined || (typeof value === 'string' && value.trim() === '') ? undefined : value,
      z.string().refine(
        isSupportedLoopbackHost,
        'HOST must be a loopback address (127.0.0.1, localhost, ::1); non-loopback binds are not supported by this local app',
      ),
    )
    .default('127.0.0.1'),
  PORT: boundedIntEnv(1, 65535).default(3000),
  API_PORT: boundedIntEnv(1, 65535).default(3001),
  DB_PATH: z.string().min(1).default('./data/minimi.sqlite'),
  MAX_SEARCH_QUERIES: boundedIntEnv(1, 12).default(12),
  SEARCH_CONCURRENCY: boundedIntEnv(1, 8).default(3),
  TURN_DEADLINE_MS: boundedIntEnv(1000, 300000).default(60000),
  MAX_MODEL_ATTEMPTS: boundedIntEnv(1, 3).default(3),
  MAX_PROVIDER_RETRY_WAIT_MS: boundedIntEnv(0, 30000).default(5000),
});

function booleanEnv(fallback: boolean) {
  return z.preprocess((value) => {
    if (value === undefined) return fallback;
    const text = String(value).trim().toLowerCase();
    if (text === 'true' || text === '1' || text === 'yes') return true;
    if (text === 'false' || text === '0' || text === 'no') return false;
    return value; // left as-is so z.boolean() rejects it with the env name in the path
  }, z.boolean());
}

function boundedIntEnv(min: number, max: number) {
  return z.preprocess(
    (value) => (value === undefined || (typeof value === 'string' && value.trim() === '') ? undefined : value),
    z.coerce.number().int().min(min).max(max),
  );
}

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Load a local env file if present so `npm run dev` and `npm start` both see
 * it. A MISSING file is ignored (defaults apply and missing keys are reported
 * honestly by the configuration status). Any other load failure is reported
 * through `onWarning` without exposing file contents.
 */
export function loadEnvFileSafe(
  filePath: string = '.env',
  onWarning: (message: string) => void = (message) => console.warn(message),
): void {
  try {
    process.loadEnvFile(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return;
    onWarning(
      `Could not load ${filePath} (${describeEnvLoadFailure(error)}). Continuing with the process environment and documented defaults.`,
    );
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') normalized[key] = value;
  }

  // Explicit, friendly failures for provider selections this build does not
  // support (rather than a generic schema error).
  const providerChecks: Array<[string, readonly string[]]> = [
    ['MODEL_PROVIDER', SUPPORTED_MODEL_PROVIDERS],
    ['SEARCH_PROVIDER', SUPPORTED_SEARCH_PROVIDERS],
    ['FALLBACK_PROVIDER', SUPPORTED_FALLBACK_PROVIDERS],
  ];
  for (const [name, allowed] of providerChecks) {
    const value = normalized[name];
    if (value !== undefined && !(allowed as readonly string[]).includes(value)) {
      throw new Error(
        `Unsupported ${name}: "${value}". This build supports only: ${allowed.join(', ')}.`,
      );
    }
  }

  const parsed = envSchema.safeParse(normalized);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const parsedEnv = parsed.data;

  // Free-tier enforcement gate: the model ID from the environment must be on
  // the verified allowlist before this process will ever dispatch to it.
  if (!isAllowedModel('gemini', parsedEnv.GEMINI_MODEL)) {
    throw new Error(
      `Unsupported GEMINI_MODEL: "${parsedEnv.GEMINI_MODEL}". Verified free models: ` +
        `${allowedModelIds('gemini').join(', ') || '(none)'}. The allowlist is the free-tier ` +
        'enforcement gate; see src/providers/model-allowlist.ts.',
    );
  }

  const keys = {
    gemini: hasValue(normalized.GEMINI_API_KEY),
    tavily: hasValue(normalized.TAVILY_API_KEY),
    groq: hasValue(normalized.GROQ_API_KEY),
  };
  const missingKeys: string[] = [];
  if (!keys.gemini) missingKeys.push('GEMINI_API_KEY');
  if (!keys.tavily) missingKeys.push('TAVILY_API_KEY');

  // Optional fallback route readiness (default 'none' needs nothing). A
  // requested-but-unready route is reported honestly and never dispatches.
  let fallbackReady = false;
  let fallbackUnavailableReason: string | null = null;
  if (parsedEnv.FALLBACK_PROVIDER === 'groq') {
    if (!keys.groq) {
      fallbackUnavailableReason = 'FALLBACK_PROVIDER=groq is set but GROQ_API_KEY is not configured; the fallback stays disabled.';
    } else if (!isAllowedModel('groq', parsedEnv.GROQ_MODEL)) {
      fallbackUnavailableReason =
        `GROQ_MODEL "${parsedEnv.GROQ_MODEL}" is not on the verified free-model allowlist for groq ` +
        `(allowed: ${allowedModelIds('groq').join(', ') || '(none)'}); the fallback stays disabled.`;
    } else {
      fallbackReady = true;
    }
  }

  return {
    modelProvider: parsedEnv.MODEL_PROVIDER,
    geminiModel: parsedEnv.GEMINI_MODEL,
    searchProvider: parsedEnv.SEARCH_PROVIDER,
    fallbackProvider: parsedEnv.FALLBACK_PROVIDER,
    groqModel: parsedEnv.GROQ_MODEL,
    fallbackReady,
    fallbackUnavailableReason,
    fallbackInputBudgetChars: parsedEnv.FALLBACK_INPUT_BUDGET_CHARS,
    freeOnly: parsedEnv.FREE_ONLY,
    host: parsedEnv.HOST,
    port: parsedEnv.PORT,
    apiPort: parsedEnv.API_PORT,
    dbPath: parsedEnv.DB_PATH,
    maxSearchQueries: parsedEnv.MAX_SEARCH_QUERIES,
    searchConcurrency: parsedEnv.SEARCH_CONCURRENCY,
    turnDeadlineMs: parsedEnv.TURN_DEADLINE_MS,
    maxModelAttempts: parsedEnv.MAX_MODEL_ATTEMPTS,
    maxProviderRetryWaitMs: parsedEnv.MAX_PROVIDER_RETRY_WAIT_MS,
    keys,
    missingKeys,
    primaryKeysConfigured: keys.gemini && keys.tavily,
  };
}
