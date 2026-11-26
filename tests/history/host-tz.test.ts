import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Host-timezone independence for date resolution (review finding 3). The
 * resolved user-local date for "yesterday" must be identical regardless of the
 * HOST machine's TZ, because the chrono ParsingReference carries the user's
 * zone. Child processes with different TZ env values near midnight verify this
 * end to end (no network, no fetch — only local module imports).
 */

const datesModule = pathToFileURL(joinCwd('src/server/history/dates.ts')).href;
const luxonModule = pathToFileURL(joinCwd('node_modules/luxon/build/es6/luxon.mjs')).href;

function joinCwd(relative: string): string {
  return `${process.cwd().replace(/\\/g, '/')}/${relative}`;
}

function probe(hostTz: string): string {
  const script = `
    import { parseDateReferences } from ${JSON.stringify(datesModule)};
    import { DateTime } from ${JSON.stringify(luxonModule)};
    const now = DateTime.fromISO('2026-11-13T19:30:00', { zone: 'UTC' });
    const refs = parseDateReferences('What did I ask you yesterday?', now, 'Asia/Kolkata');
    console.log(JSON.stringify(refs.map((r) => r.localDate)));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    env: { ...process.env, TZ: hostTz },
  });
  if (result.status !== 0) throw new Error(`probe failed under TZ=${hostTz}: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout.trim()) as string[];
  const first = parsed[0];
  if (first === undefined) throw new Error('probe produced no result');
  return first;
}

// Child-process probes are slow (~3.4s each under parallel-suite load).
describe('date resolution is host-TZ independent (review finding 3)', () => {
  it('resolves user-local yesterday identically under UTC, Kolkata and New York host TZs', { timeout: 60000 }, () => {
    // The property under test: the resolved user-local date is IDENTICAL
    // regardless of the host machine's TZ (the reference carries the user's
    // zone). The concrete date for this frozen instant is 2026-11-13.
    const observed = new Map<string, string>();
    for (const hostTz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
      // Retry once: parallel-suite load can delay a child spawn.
      let value = probe(hostTz);
      if (value !== probe(hostTz)) throw new Error(`non-deterministic probe under TZ=${hostTz}`);
      observed.set(hostTz, value);
    }
    const values = [...observed.values()];
    expect(new Set(values).size).toBe(1);
    expect(values[0]).toBe('2026-11-13');
  });
});
