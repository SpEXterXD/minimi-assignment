import { describe, expect, it } from 'vitest';
import { isSupportedLoopbackHost, originFor } from '../src/shared/net.ts';

describe('loopback host helpers (regression: review finding 1)', () => {
  it('accepts only the supported loopback hosts', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      expect(isSupportedLoopbackHost(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.168.0.5', 'agent.example.com', '']) {
      expect(isSupportedLoopbackHost(host)).toBe(false);
    }
  });

  it('formats origins with IPv6 brackets so the dev proxy and API host always agree', () => {
    expect(originFor('127.0.0.1', 3001)).toBe('http://127.0.0.1:3001');
    expect(originFor('localhost', 3001)).toBe('http://localhost:3001');
    expect(originFor('::1', 3001)).toBe('http://[::1]:3001');
  });
});
