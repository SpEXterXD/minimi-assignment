export type ModelProviderId = 'gemini' | 'groq';

export interface AllowlistEntry {
  provider: ModelProviderId;
  modelId: string;
  transport: 'openai-compatible';
  verification: {
    status: 'verified-docs' | 'verified-live' | 'documented-candidate';
    /** ISO date the official pages were last accessed. */
    checkedOn: string;
    sourceUrl: string;
    note: string;
  };
}

/**
 * Verified free-model allowlist — the hard gate applied before any inference
 * request (at config load and again inside every provider dispatch). Entries
 * are added only after re-reading the official pricing/eligibility pages, never
 * from an unverified model name arriving via configuration. FREE_ONLY is a
 * route-policy flag; this allowlist is the actual enforcement point.
 */
export const VERIFIED_FREE_MODELS: readonly AllowlistEntry[] = [
  {
    provider: 'groq',
    modelId: 'openai/gpt-oss-120b',
    transport: 'openai-compatible',
    verification: {
      status: 'documented-candidate',
      checkedOn: '2026-11-15',
      sourceUrl: 'https://console.groq.com/docs/rate-limits#free-plan-limits',
      note:
        'Official docs (accessed 2026-11-15): the Free Plan limits table lists openai/gpt-oss-120b ' +
        '(30 RPM / 1K RPD / 8K TPM / 200K TPD) — published plan limits, NOT account-specific guarantees ' +
        '(exact limits live on the account limits page; card requirement is not documented and not claimed). ' +
        'https://console.groq.com/docs/models: production model, 131,072-token context. ' +
        'https://console.groq.com/docs/tool-use: tool use supported, PARALLEL tool calls NOT supported. ' +
        'https://console.groq.com/docs/structured-outputs: structured outputs supported, but strict mode ' +
        'requires every field in required (our proposal schema has optional fields, so only best-effort ' +
        'json_schema mode is used, with server-side Zod validation and the existing repair path), and ' +
        'streaming is NOT supported together with structured outputs (structured requests are sent ' +
        'non-streaming and surfaced as one synthetic stream). LIVE ENDPOINT BEHAVIOR IS UNVERIFIED — ' +
        'no inference probes have been run; the route stays disabled unless FALLBACK_PROVIDER=groq.',
    },
  },
  {
    provider: 'gemini',
    modelId: 'gemini-3.5-flash-lite',
    transport: 'openai-compatible',
    verification: {
      status: 'verified-docs',
      checkedOn: '2026-11-24',
      sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.5-flash-lite#pricing',
      note: 'Google lists free-tier text input and output, function calling, and structured outputs. Account limits vary.',
    },
  },
  {
    provider: 'gemini',
    modelId: 'gemini-3.8-flash',
    transport: 'openai-compatible',
    verification: {
      status: 'verified-docs',
      checkedOn: '2026-11-13',
      sourceUrl: 'https://aistudio.google.com/docs/pricing#gemini-3.8-flash',
      note:
        'Official pricing page shows text input and output "Free of charge" on the Free Tier ' +
        '(accessed 2026-11-13). Interactive free-tier rate limits are not published on the docs ' +
        'pages (limits are per project; see "View your active rate limits in AI Studio"), so ' +
        'account-level quota stays unverified until a live probe. Free-tier content may be used ' +
        'by Google to improve products; Batch/Flex and Search/Maps grounding are not free-tier features.',
    },
  },
];

export function allowedModelIds(provider: string): string[] {
  return VERIFIED_FREE_MODELS.filter((entry) => entry.provider === provider).map(
    (entry) => entry.modelId,
  );
}

export function isAllowedModel(provider: string, modelId: string): boolean {
  return VERIFIED_FREE_MODELS.some(
    (entry) => entry.provider === provider && entry.modelId === modelId,
  );
}

export function getAllowedModelEntry(provider: string, modelId: string): AllowlistEntry | null {
  return (
    VERIFIED_FREE_MODELS.find(
      (entry) => entry.provider === provider && entry.modelId === modelId,
    ) ?? null
  );
}

export function assertModelAllowed(provider: string, modelId: string): void {
  if (isAllowedModel(provider, modelId)) return;
  throw new Error(
    `Model "${modelId}" is not on the verified free-model allowlist for provider "${provider}". ` +
      `Allowed: ${allowedModelIds(provider).join(', ') || '(none)'}. ` +
      'Only re-verified free models may be used; update src/providers/model-allowlist.ts after checking the official pricing pages.',
  );
}
