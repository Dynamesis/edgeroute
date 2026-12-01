/** What the Docker build does to a request and its settings before the Worker sees them. */

/**
 * Adapt a request that arrived through Caddy. Rate limiting reads `CF-Connecting-IP`, so it must come from the
 * last `X-Forwarded-For` value (added by our proxy) and never from the client. TLS ends at the proxy.
 */
export function fromProxy(request: Request): Request {
  const url = new URL(request.url);
  if (request.headers.get('X-Forwarded-Proto') === 'https') url.protocol = 'https:';
  const out = new Request(url, request);
  const ip = request.headers.get('X-Forwarded-For')?.split(',').pop()?.trim();
  if (ip) out.headers.set('CF-Connecting-IP', ip);
  else out.headers.delete('CF-Connecting-IP');
  // The router falls back to it for the request ID without checking it, so a client's own must not get in.
  out.headers.delete('cf-ray');
  return out;
}

/** workerd gives an unset environment variable as null and Compose passes empty strings: treat both as unset. */
export function cleanEnv<T extends object>(env: T): T {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== null && v !== '')) as T;
}
