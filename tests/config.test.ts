import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config.ts';

describe('loadConfig', () => {
  it('applies documented defaults with an empty environment', () => {
    const config = loadConfig({});
    expect(config.modelProvider).toBe('gemini');
    expect(config.geminiModel).toBe('gemini-3.5-flash-lite');
    expect(config.searchProvider).toBe('tavily');
    expect(config.fallbackProvider).toBe('none');
    expect(config.freeOnly).toBe(true);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3000);
    expect(config.apiPort).toBe(3001);
    expect(config.dbPath).toBe('./data/minimi.sqlite');
    expect(config.maxSearchQueries).toBe(12);
    expect(config.searchConcurrency).toBe(3);
    expect(config.turnDeadlineMs).toBe(60000);
    expect(config.maxModelAttempts).toBe(3);
    expect(config.maxProviderRetryWaitMs).toBe(5000);
    expect(config.keys).toEqual({ gemini: false, tavily: false, groq: false });
    expect(config.missingKeys).toEqual(['GEMINI_API_KEY', 'TAVILY_API_KEY']);
    expect(config.primaryKeysConfigured).toBe(false);
  });

  it('reads overrides and parses boolean-like values', () => {
    const config = loadConfig({
      FREE_ONLY: 'false',
      PORT: '3010',
      API_PORT: '3011',
      HOST: '127.0.0.1',
      DB_PATH: './data/other.sqlite',
      MAX_SEARCH_QUERIES: '5',
      SEARCH_CONCURRENCY: '4',
      GEMINI_API_KEY: 'test-gemini-key',
      TAVILY_API_KEY: 'test-tavily-key',
    });
    expect(config.freeOnly).toBe(false);
    expect(config.port).toBe(3010);
    expect(config.apiPort).toBe(3011);
    expect(config.dbPath).toBe('./data/other.sqlite');
    expect(config.maxSearchQueries).toBe(5);
    expect(config.searchConcurrency).toBe(4);
    expect(config.keys).toEqual({ gemini: true, tavily: true, groq: false });
    expect(config.missingKeys).toEqual([]);
    expect(config.primaryKeysConfigured).toBe(true);
  });

  it('treats empty and whitespace-only key values as missing', () => {
    const config = loadConfig({ GEMINI_API_KEY: '   ', TAVILY_API_KEY: '' });
    expect(config.keys).toEqual({ gemini: false, tavily: false, groq: false });
  });

  it('rejects unsupported provider selections with explicit messages', () => {
    expect(() => loadConfig({ MODEL_PROVIDER: 'openai' })).toThrowError(/MODEL_PROVIDER/);
    expect(() => loadConfig({ SEARCH_PROVIDER: 'serpapi' })).toThrowError(/SEARCH_PROVIDER/);
    // The Groq fallback route is optional and default-off: requested but
    // unconfigured/unverified routes are reported honestly and never dispatch.
    const unconfigured = loadConfig({ FALLBACK_PROVIDER: 'groq' });
    expect(unconfigured.fallbackProvider).toBe('groq');
    expect(unconfigured.fallbackReady).toBe(false);
    expect(unconfigured.fallbackUnavailableReason).toContain('GROQ_API_KEY');

    const unverified = loadConfig({ FALLBACK_PROVIDER: 'groq', GROQ_API_KEY: 'groq-key-test-value', GROQ_MODEL: 'meta-llama/llama-3.3-70b-versatile' });
    expect(unverified.fallbackReady).toBe(false);
    expect(unverified.fallbackUnavailableReason).toContain('allowlist');

    const ready = loadConfig({ FALLBACK_PROVIDER: 'groq', GROQ_API_KEY: 'groq-key-test-value' });
    expect(ready.fallbackReady).toBe(true);
    expect(ready.fallbackUnavailableReason).toBeNull();

    expect(() => loadConfig({ FALLBACK_PROVIDER: 'openai' })).toThrowError(/FALLBACK_PROVIDER/);
  });

  it('rejects out-of-range or malformed budget values', () => {
    expect(() => loadConfig({ MAX_SEARCH_QUERIES: '13' })).toThrowError(/Invalid configuration/);
    expect(() => loadConfig({ MAX_SEARCH_QUERIES: '0' })).toThrowError(/MAX_SEARCH_QUERIES/);
    expect(() => loadConfig({ TURN_DEADLINE_MS: '100' })).toThrowError(/TURN_DEADLINE_MS/);
    expect(() => loadConfig({ MAX_MODEL_ATTEMPTS: '4' })).toThrowError(/MAX_MODEL_ATTEMPTS/);
    expect(() => loadConfig({ API_PORT: '70000' })).toThrowError(/API_PORT/);
    expect(() => loadConfig({ FREE_ONLY: 'maybe' })).toThrowError(/FREE_ONLY/);
  });

  it('never exposes secret key values in derived configuration', () => {
    const geminiSecret = 'sk-super-secret-gemini-value';
    const tavilySecret = 'fixture-secret-tavily-value';
    const config = loadConfig({ GEMINI_API_KEY: geminiSecret, TAVILY_API_KEY: tavilySecret });
    expect(config.keys.gemini).toBe(true);
    expect(config.keys.tavily).toBe(true);
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain(geminiSecret);
    expect(serialized).not.toContain(tavilySecret);
  });

  it('enforces loopback-only HOST values (regression: review finding 1)', () => {
    expect(() => loadConfig({ HOST: '0.0.0.0' })).toThrowError(/HOST/);
    expect(() => loadConfig({ HOST: '192.168.1.10' })).toThrowError(/HOST/);
    expect(() => loadConfig({ HOST: 'agent.example.com' })).toThrowError(/HOST/);
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      expect(loadConfig({ HOST: host }).host).toBe(host);
    }
  });

  it('enforces the verified free-model allowlist for GEMINI_MODEL (regression: review finding 3)', () => {
    expect(() => loadConfig({ GEMINI_MODEL: 'gemini-2.5-pro' })).toThrowError(/GEMINI_MODEL/);
    expect(() => loadConfig({ GEMINI_MODEL: 'gemini-2.5-pro' })).toThrowError(/gemini-3.8-flash/);
    expect(loadConfig({ GEMINI_MODEL: 'gemini-3.8-flash' }).geminiModel).toBe('gemini-3.8-flash');
  });
});
