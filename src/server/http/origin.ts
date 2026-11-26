import { originFor, type LoopbackHost } from '../../shared/net.ts';

/**
 * Write-route origin validation (brief §13). The dev UI reaches the API
 * through Vite's same-origin proxy, so a browser POST carries an Origin of the
 * loopback UI. Non-browser clients without an allowed Origin are rejected on
 * write routes — the absence of CORS headers alone is NOT the protection.
 */
export function allowedLoopbackOrigins(port: number): Set<string> {
  const hosts: LoopbackHost[] = ['127.0.0.1', 'localhost', '::1'];
  return new Set(hosts.map((host) => originFor(host, port)));
}

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return false;
  return allowedLoopbackOrigins(port).has(origin);
}
