import { describe, expect, it } from 'vitest';
import { normalizeQueryPlan } from '../../src/server/search/normalize.ts';
import type { ToolCall } from '../../src/providers/types.ts';

function call(id: string, args: unknown): ToolCall {
  return { id, name: 'web_search', argumentsJson: typeof args === 'string' ? args : JSON.stringify(args) };
}

describe('query normalization (brief §7)', () => {
  it('trims and collapses whitespace without changing research intent', () => {
    const plan = normalizeQueryPlan([call('c1', { queries: [{ query: '  postgres   hosting\tpricing  ' }] })]);
    expect(plan.queries[0]?.query).toBe('postgres hosting pricing');
    expect(plan.invalid).toHaveLength(0);
  });

  it('accepts Gemini string queries and preserves object filters in the same batch', () => {
    const plan = normalizeQueryPlan([call('c1', {
      queries: ['  PostgreSQL 18 support ', { query: 'release notes', includeDomains: ['postgresql.org'] }],
    })]);
    expect(plan.invalid).toHaveLength(0);
    expect(plan.queries.map(({ query, includeDomains }) => ({ query, includeDomains }))).toEqual([
      { query: 'PostgreSQL 18 support', includeDomains: [] },
      { query: 'release notes', includeDomains: ['postgresql.org'] },
    ]);
  });

  it('rejects empty and whitespace-only queries as invalid members (whole call fails the strict schema)', () => {
    const plan = normalizeQueryPlan([call('c1', { queries: [{ query: '   ' }, { query: 'ok query' }] })]);
    // One invalid member poisons the whole call: zero queries survive, and the
    // runner routes this through whole-batch rejection/repair.
    expect(plan.queries).toHaveLength(0);
    expect(plan.invalid).toHaveLength(1);
    expect(plan.invalid[0]?.callId).toBe('c1');
  });

  it('validates domain forms and rejects URLs, paths, spaces and wildcards', () => {
    const plan = normalizeQueryPlan([
      call('c1', { queries: [{ query: 'q1', includeDomains: ['example.com', 'https://evil.com/path', '*.net', 'bad domain'] }] }),
    ]);
    expect(plan.queries).toHaveLength(0);
    expect(plan.invalid[0]?.reason).toContain('invalid includeDomains');
    const ok = normalizeQueryPlan([call('c1', { queries: [{ query: 'q1', includeDomains: ['Example.COM', 'docs.example.co.uk'] }] })]);
    expect(ok.queries[0]?.includeDomains).toEqual(['example.com', 'docs.example.co.uk']);
  });

  it('deduplicates equivalent queries case-insensitively and associates every original call ID', () => {
    const plan = normalizeQueryPlan([
      call('c1', { queries: [{ query: 'Postgres Pricing' }] }),
      call('c2', { queries: [{ query: 'postgres pricing' }] }),
    ]);
    expect(plan.queries).toHaveLength(1);
    expect(plan.queries[0]?.callIds).toEqual(['c1', 'c2']);
    expect(plan.totalRequested).toBe(2);
  });

  it('keeps queries with different filters distinct (different research intents)', () => {
    const plan = normalizeQueryPlan([
      call('c1', { queries: [{ query: 'release notes' }, { query: 'release notes', timeRange: 'year' }] }),
    ]);
    expect(plan.queries).toHaveLength(2);
  });

  it('rejects arguments that are not valid JSON or fail the strict schema', () => {
    const plan = normalizeQueryPlan([call('c1', '{broken'), call('c2', [])]);
    expect(plan.invalid).toHaveLength(2);
    expect(plan.queries).toHaveLength(0);
  });
});
