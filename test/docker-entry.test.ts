import { env as rawEnv } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import entry from '../docker/entry';
import { cleanEnv, fromProxy } from '../docker/from-proxy';
import { flushCache, type Env } from '../src/config';
import { baseConfig, stubBackend } from './helpers';

const env = rawEnv as unknown as Env;
const URL_ = 'http://h.example.test/a?b=1';
const through = (headers: Record<string, string>) => fromProxy(new Request(URL_, { headers }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fromProxy', () => {
  it('takes the client IP from the last X-Forwarded-For value', () => {
    const req = through({ 'X-Forwarded-For': '198.51.100.1, 203.0.113.7', 'CF-Connecting-IP': '203.0.113.200' });
    expect(req.headers.get('CF-Connecting-IP')).toBe('203.0.113.7');
  });

  it.each([[{}], [{ 'X-Forwarded-For': '' }]])('removes CF-Connecting-IP without X-Forwarded-For (%o)', xff => {
    const req = through({ 'CF-Connecting-IP': '203.0.113.200', ...xff });
    expect(req.headers.has('CF-Connecting-IP')).toBe(false);
  });

  // The router takes it as the request ID, unchecked: only Cloudflare may set it, and there is no Cloudflare here.
  it('removes a CF-Ray the client sent', () => {
    expect(through({ 'CF-Ray': 'chosen by the client' }).headers.has('CF-Ray')).toBe(false);
  });

  it('uses https when X-Forwarded-Proto says so', () => {
    expect(through({ 'X-Forwarded-Proto': 'https' }).url).toBe('https://h.example.test/a?b=1');
    expect(through({}).url).toBe(URL_);
  });

  it('keeps method, body and Upgrade header', async () => {
    const req = fromProxy(new Request(URL_, { method: 'POST', body: 'data', headers: { Upgrade: 'websocket' } }));
    expect(req.method).toBe('POST');
    expect(req.headers.get('Upgrade')).toBe('websocket');
    expect(await req.text()).toBe('data');
  });
});

describe('cleanEnv', () => {
  it('drops null and empty strings only', () => {
    const kv = {};
    const out = cleanEnv({ A: null, B: '', C: 'false', D: kv });
    expect(Object.keys(out)).toEqual(['C', 'D']);
    expect(out.D).toBe(kv);
  });
});

describe('entry', () => {
  it('empty settings behave as unset', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    stubBackend();
    await env.PROXY_CONFIG.put('config', JSON.stringify(baseConfig()));
    flushCache();
    const testEnv = { ...env, LOG_SUCCESS_SAMPLE: null, ADMIN_KEY: '' } as unknown as Env;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const send = (path: string, headers: Record<string, string> = {}) =>
      entry.fetch(new Request(`http://proxy.example.test${path}`, { headers }), testEnv, ctx);

    expect((await send('/api/x')).status).toBe(200);
    expect(logged.mock.calls.flat().join('\n')).toContain('"matchedPrefix":"/api"');
    expect((await send('/admin/config', { 'X-Admin-Key': '' })).status).toBe(401);
  });
});
