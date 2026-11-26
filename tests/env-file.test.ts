import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnvFileSafe } from '../src/server/config.ts';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'minimi-env-test-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('loadEnvFileSafe (regression: review finding 2)', () => {
  it('ignores a missing env file silently', () => {
    const onWarning = vi.fn();
    loadEnvFileSafe(join(workDir, 'definitely-missing.env'), onWarning);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('reports non-missing load failures safely (directory instead of file)', () => {
    const target = join(workDir, 'actually-a-directory.env');
    mkdirSync(target);
    const onWarning = vi.fn();
    loadEnvFileSafe(target, onWarning);
    expect(onWarning).toHaveBeenCalledTimes(1);
    const message = onWarning.mock.calls[0]?.[0] as string | undefined;
    expect(typeof message).toBe('string');
    expect(message).toContain('Could not load');
    expect(message).toContain(target);
  });

  it('keeps the process environment working when the file is missing', () => {
    // Does not throw, and the ambient process environment is untouched.
    expect(() => loadEnvFileSafe(join(workDir, 'missing.env'))).not.toThrow();
    expect(process.env.PATH).toBeDefined();
  });
});
