import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config';
import { BACKEND, baseConfig, call, stubBackend } from './helpers';

const cfg = (extra = {}) =>
  baseConfig({ routes: [{ prefix: '/i', target: `${BACKEND}/i`, hmacRequired: false, idempotencyTtl: 60, ...extra }] });
const reply =
  (extra: Record<string, string> = {}) =>
  () =>
    new Response('created', { status: 201, headers: { 'Content-Length': '7', ...extra } });
let n = 0;
const path = () => `/i/${Date.now()}-${n++}`; // KV outlives a test, so each test gets its own URL
const post = (body: string) => ({ method: 'POST', headers: { 'Content-Length': String(body.length) }, body });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('idempotencyTtl validation', () => {
  it.each([[0], [59], [-1], ['x'], [86401]])('rejects idempotencyTtl %s', v => {
    expect(() => validateConfig({ routes: [{ prefix: '/', target: BACKEND, idempotencyTtl: v }] })).toThrow(/idempotencyTtl/);
  });
  it('accepts 60', () => {
    expect(() => validateConfig({ routes: [{ prefix: '/', target: BACKEND, idempotencyTtl: 60 }] })).not.toThrow();
  });
});

describe('duplicate replay', () => {
  it('replays the stored response for an identical POST without calling the backend', async () => {
    const calls = stubBackend(reply());
    const p = path();
    const a = await call(p, post('{"a":1}'), { config: cfg() });
    const b = await call(p, post('{"a":1}'), { config: cfg() });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(await b.text()).toBe('created');
    expect(b.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(a.headers.get('X-Idempotent-Replay')).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['another body', (p: string) => [p, post('{"a":2}')] as const],
    ['another query', (p: string) => [`${p}?x=1`, post('{"a":1}')] as const],
    ['another method', (p: string) => [p, { ...post('{"a":1}'), method: 'PUT' }] as const]
  ])('treats %s as a new request', async (_name, make) => {
    const calls = stubBackend(reply());
    const p = path();
    await call(p, post('{"a":1}'), { config: cfg() });
    const [p2, init] = make(p);
    const r = await call(p2, init, { config: cfg() });
    expect(r.headers.get('X-Idempotent-Replay')).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('does nothing on routes without idempotencyTtl', async () => {
    const calls = stubBackend(reply());
    const p = path();
    const plain = baseConfig({ routes: [{ prefix: '/i', target: `${BACKEND}/i`, hmacRequired: false }] });
    await call(p, post('x'), { config: plain });
    await call(p, post('x'), { config: plain });
    expect(calls).toHaveLength(2);
  });

  it('does not touch GET', async () => {
    const calls = stubBackend(reply());
    const p = path();
    await call(p, {}, { config: cfg() });
    await call(p, {}, { config: cfg() });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['a 500', () => new Response('boom', { status: 500, headers: { 'Content-Length': '4' } })],
    ['Set-Cookie', reply({ 'Set-Cookie': 'a=b' })],
    ['no-store', reply({ 'Cache-Control': 'no-store' })]
  ])('does not store %s', async (_name, r) => {
    const calls = stubBackend(r);
    const p = path();
    await call(p, post('x'), { config: cfg() });
    await call(p, post('x'), { config: cfg() });
    expect(calls).toHaveLength(2);
  });

  it('applies the current CORS policy and its own request id to a replay', async () => {
    stubBackend(reply({ 'Access-Control-Allow-Origin': 'https://evil.example.test', 'X-Request-Id': 'backend-id' }));
    const p = path();
    await call(p, post('x'), { config: cfg() });
    const b = await call(p, { ...post('x'), headers: { 'Content-Length': '1', Origin: 'https://evil.example.test' } }, { config: cfg() });
    expect(b.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(b.headers.get('Access-Control-Allow-Origin')).not.toBe('https://evil.example.test');
    expect(b.headers.get('X-Request-Id')).not.toBe('backend-id');
  });
});
