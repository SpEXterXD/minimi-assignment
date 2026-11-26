import { describe, expect, it } from 'vitest';
import {
  allowedModelIds,
  assertModelAllowed,
  getAllowedModelEntry,
  isAllowedModel,
  VERIFIED_FREE_MODELS,
} from '../src/providers/model-allowlist.ts';

describe('verified free-model allowlist (regression: review finding 3)', () => {
  it('contains the documented free candidate for the gemini provider', () => {
    expect(isAllowedModel('gemini', 'gemini-3.8-flash')).toBe(true);
    expect(allowedModelIds('gemini')).toContain('gemini-3.8-flash');
  });

  it('rejects unverified models and other providers', () => {
    expect(isAllowedModel('gemini', 'gemini-2.5-pro')).toBe(false);
    expect(isAllowedModel('gemini', 'gemini-4-carbon')).toBe(false);
    expect(isAllowedModel('gemini', 'gemini-3.8-flash-lite')).toBe(false);
    expect(isAllowedModel('openai', 'gpt-4o')).toBe(false);
    // Groq route (Slice 6): only the documented-candidate free-plan model is
    // admitted; other Groq models (paid/enterprise or unverified) are not.
    expect(isAllowedModel('groq', 'openai/gpt-oss-120b')).toBe(true);
    expect(isAllowedModel('groq', 'meta-llama/llama-3.3-70b-versatile')).toBe(false);
    expect(isAllowedModel('groq', 'openai/gpt-oss-20b')).toBe(false);
    expect(() => assertModelAllowed('groq', 'openai/gpt-oss-20b')).toThrowError(/allowlist/);
    expect(() => assertModelAllowed('gemini', 'gemini-2.5-pro')).toThrowError(/allowlist/);
  });

  it('accepts allowlisted models via the assertion helper', () => {
    expect(() => assertModelAllowed('gemini', 'gemini-3.8-flash')).not.toThrow();
  });

  it('records verification provenance for every entry', () => {
    expect(VERIFIED_FREE_MODELS.length).toBeGreaterThan(0);
    for (const entry of VERIFIED_FREE_MODELS) {
      expect(['verified-docs', 'verified-live', 'documented-candidate']).toContain(
        entry.verification.status,
      );
      expect(entry.verification.sourceUrl).toMatch(/^https:\/\//);
      expect(entry.verification.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.verification.note.length).toBeGreaterThan(20);
    }
    const entry = getAllowedModelEntry('gemini', 'gemini-3.8-flash');
    expect(entry?.transport).toBe('openai-compatible');
  });
});
