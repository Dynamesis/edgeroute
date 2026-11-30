import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKEND, baseConfig, call, stubBackend } from './helpers';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const request = { headers: { 'CF-Connecting-IP': '203.0.113.9' } };

describe('off Cloudflare', () => {
  it('does not forward CF-Connecting-IP when self-hosted', async () => {
    const calls = stubBackend();
    await call('/api/x', request, { envOver: { SELF_HOSTED: 'true' } });
    expect(calls[0]!.headers.has('CF-Connecting-IP')).toBe(false);
    expect(calls[0]!.headers.get('X-Forwarded-For')).toBe('203.0.113.9');
  });

  it('keeps forwarding it otherwise', async () => {
    const calls = stubBackend();
    await call('/api/x', request);
    expect(calls[0]!.headers.get('CF-Connecting-IP')).toBe('203.0.113.9');
  });

  it('treats a failing cache lookup as a miss', async () => {
    // What workerd does without a cache service configured.
    const cache = (caches as unknown as { default: Cache }).default;
    const match = vi.spyOn(cache, 'match').mockRejectedValue(new Error('No Cache was configured'));
    vi.spyOn(cache, 'put').mockRejectedValue(new Error('No Cache was configured'));
    stubBackend(() => new Response('hello', { headers: { 'Content-Length': '5' } }));
    const config = baseConfig({ routes: [{ prefix: '/c', target: `${BACKEND}/c`, hmacRequired: false, cacheTtl: 60 }] });
    const res = await call('/c/down', {}, { config });
    expect(match).toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
  });
});
