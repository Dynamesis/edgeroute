import { env as rawEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import entry, { cron } from '../docker/entry';
import { resetMetrics } from '../docker/otel';
import { resetBreakers } from '../src/balancer';
import { flushCache, type Env } from '../src/config';
import { BACKEND, baseConfig, signed, stubBackend } from './helpers';

const env = rawEnv as unknown as Env;
const COLLECTOR = 'http://collector.example.test:4318';
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const settings = (over: Record<string, string> = {}) =>
  ({
    ...env,
    METRICS: undefined,
    AUTH_SALT: 'default-secret',
    AUTH_KEYS: '{"k1":"s1"}',
    OTEL_EXPORTER_OTLP_ENDPOINT: COLLECTOR,
    ...over
  }) as unknown as Env;

const send = (testEnv: Env, path: string, init: RequestInit = {}) =>
  entry.fetch(new Request(`http://proxy.example.test${path}`, init), testEnv, ctx);

const tick = (testEnv: Env) => cron.fetch(new Request('http://127.0.0.1:8788/'), testEnv);

interface Point {
  attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
  startTimeUnixNano: string;
  timeUnixNano: string;
  count: string;
  sum: number;
  bucketCounts: string[];
  explicitBounds: number[];
}

/** The data points of one export, with attributes flattened to an object. */
async function points(request: Request) {
  const body = (await request.clone().json()) as {
    resourceMetrics: Array<{
      resource: { attributes: Point['attributes'] };
      scopeMetrics: Array<{
        metrics: Array<{ name: string; unit: string; histogram: { aggregationTemporality: number; dataPoints: Point[] } }>;
      }>;
    }>;
  };
  const resource = body.resourceMetrics[0]!;
  expect(resource.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'edgeroute' } });
  const metric = resource.scopeMetrics[0]!.metrics[0]!;
  expect(metric.name).toBe('edgeroute.request.duration');
  expect(metric.unit).toBe('s');
  expect(metric.histogram.aggregationTemporality).toBe(2); // cumulative
  return metric.histogram.dataPoints.map(p => ({
    ...p,
    attrs: Object.fromEntries(p.attributes.map(a => [a.key, a.value.stringValue ?? Number(a.value.intValue)]))
  }));
}

const exportsIn = (calls: Request[]) => calls.filter(c => c.url.startsWith(COLLECTOR));

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  resetMetrics();
  resetBreakers();
  await env.PROXY_CONFIG.put('config', JSON.stringify(baseConfig()));
  flushCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OpenTelemetry metrics (Docker)', () => {
  it('exports a cumulative request duration histogram over OTLP/HTTP', async () => {
    const calls = stubBackend();
    const testEnv = settings();
    await send(testEnv, '/api/a?token=hidden');
    await send(testEnv, '/api/b');
    await send(testEnv, '/missing/page');
    await tick(testEnv);

    const [first] = exportsIn(calls);
    expect(first!.url).toBe(`${COLLECTOR}/v1/metrics`);
    expect(first!.method).toBe('POST');
    expect(first!.headers.get('Content-Type')).toBe('application/json');

    const out = await points(first!);
    expect(out.map(p => [p.attrs, p.count])).toEqual([
      [
        {
          'edgeroute.route': '/api',
          'http.request.method': 'GET',
          'http.response.status_code': 200,
          'edgeroute.backend': BACKEND
        },
        '2'
      ],
      [{ 'http.request.method': 'GET', 'http.response.status_code': 404 }, '1']
    ]);
    const proxied = out[0]!;
    expect(proxied.bucketCounts).toHaveLength(proxied.explicitBounds.length + 1);
    expect(proxied.bucketCounts.reduce((n, c) => n + Number(c), 0)).toBe(2);
    expect(proxied.sum).toBeGreaterThanOrEqual(0);
    expect(proxied.sum).toBeLessThan(5); // seconds, not milliseconds
    expect(BigInt(proxied.timeUnixNano)).toBeGreaterThanOrEqual(BigInt(proxied.startTimeUnixNano));
    expect(BigInt(proxied.startTimeUnixNano)).toBeGreaterThan(1_600_000_000_000_000_000n);

    await send(testEnv, '/api/c');
    await tick(testEnv);
    const again = await points(exportsIn(calls)[1]!);
    expect(again[0]!.count).toBe('3');
    expect(again[0]!.startTimeUnixNano).toBe(proxied.startTimeUnixNano);
  });

  it('labels a key id only after its signature is verified', async () => {
    const calls = stubBackend();
    const testEnv = settings();
    await send(testEnv, '/api/secure/x', {
      headers: { ...(await signed('/api/secure/x', { secret: 's1' })), 'X-Key-Id': 'k1' }
    });
    await send(testEnv, '/api/secure/x', { headers: { 'X-Key-Id': 'made-up-by-caller' } });
    await tick(testEnv);

    const out = await points(exportsIn(calls)[0]!);
    expect(out.map(p => [p.attrs['edgeroute.outcome'], p.attrs['edgeroute.key_id']])).toEqual([
      ['AUTH_SUCCESS', 'k1'],
      ['HMAC_VERIFICATION_FAILED', undefined]
    ]);
    expect(await exportsIn(calls)[0]!.text()).not.toContain('made-up-by-caller');
  });

  it('groups unusual methods together', async () => {
    const calls = stubBackend();
    const testEnv = settings();
    await send(testEnv, '/missing', { method: 'PROPFIND' });
    await tick(testEnv);
    expect((await points(exportsIn(calls)[0]!))[0]!.attrs['http.request.method']).toBe('_OTHER');
  });

  it('sends OTEL_EXPORTER_OTLP_HEADERS, URL-decoded, and accepts a trailing slash', async () => {
    const calls = stubBackend();
    const testEnv = settings({
      OTEL_EXPORTER_OTLP_ENDPOINT: `${COLLECTOR}/`,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20abc==, x-tenant = one'
    });
    await send(testEnv, '/api/a');
    await tick(testEnv);

    const [out] = exportsIn(calls);
    expect(out!.url).toBe(`${COLLECTOR}/v1/metrics`);
    expect(out!.headers.get('Authorization')).toBe('Bearer abc==');
    expect(out!.headers.get('x-tenant')).toBe('one');
    expect(out!.redirect).toBe('manual'); // credentials never follow a redirect
  });

  it('sends nothing while OTEL_EXPORTER_OTLP_ENDPOINT is empty', async () => {
    const calls = stubBackend();
    const testEnv = settings({ OTEL_EXPORTER_OTLP_ENDPOINT: '' });
    await send(testEnv, '/api/a');
    await tick(testEnv);
    expect(calls.map(c => new URL(c.url).origin)).toEqual([BACKEND]);
  });

  it.each([
    ['a header value that is not allowed', { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=top-secret%0Ax' }],
    ['broken URL encoding', { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=top-secret%' }],
    ['an endpoint that is not a URL', { OTEL_EXPORTER_OTLP_ENDPOINT: 'top-secret' }]
  ])('logs %s without repeating the setting', async (_name, over) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const testEnv = settings(over);
    await send(testEnv, '/missing');
    expect((await tick(testEnv)).status).toBe(200);
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('OTLP metrics export failed');
    expect(logged).not.toContain('top-secret');
  });

  it.each([
    ['an error status', () => new Response('no', { status: 503 })],
    [
      'a network error',
      (): Response => {
        throw new Error('connection refused');
      }
    ]
  ])('keeps running after %s from the collector, without logging the headers', async (_name, reply) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubBackend(reply);
    const testEnv = settings({ OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=top-secret' });
    await send(testEnv, '/missing');
    const res = await tick(testEnv);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ down: [] });
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('OTLP metrics export failed');
    expect(logged).not.toContain('top-secret');
  });
});
