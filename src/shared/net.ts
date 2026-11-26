/** Loopback hosts this local application is allowed to bind. */
export const SUPPORTED_LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const;

export type LoopbackHost = (typeof SUPPORTED_LOOPBACK_HOSTS)[number];

export function isSupportedLoopbackHost(value: string): value is LoopbackHost {
  return (SUPPORTED_LOOPBACK_HOSTS as readonly string[]).includes(value);
}

/** Origin string for a loopback host, with IPv6 brackets where required. */
export function originFor(host: LoopbackHost, port: number): string {
  const hostname = host === '::1' ? '[::1]' : host;
  return `http://${hostname}:${port}`;
}
