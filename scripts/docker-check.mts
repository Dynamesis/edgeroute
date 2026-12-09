// End-to-end check of the Docker setup: node scripts/docker-check.mts (needs Docker with Compose, nothing else).
// Builds the image, runs it behind Caddy next to a test backend, and always removes the containers and volumes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const ADMIN_KEY = 'check-admin-key'; // test values, as in docker/test/check.env
const AUTH_SALT = 'check-auth-salt';
const HTTP = 'http://localhost:18080';
const HTTPS = 'https://localhost:18443';
const BACKEND = 'http://testbackend:8080';

// Variables from the shell would override docker/test/check.env, so drop every one the Compose files read.
const baseEnv = { ...process.env };
for (const name of [
  'ADMIN_KEY',
  'AUTH_SALT',
  'AUTH_KEYS',
  'TURNSTILE_SECRET_KEY',
  'BACKEND_SECRET',
  'BACKEND_SECRET_HEADER',
  'ALLOW_HTTP_TARGETS',
  'REQUEST_TIMEOUT',
  'CACHE_TTL',
  'LOG_SUCCESS_SAMPLE',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'SITE_ADDRESS',
  'TLS_DIRECTIVE',
  'HTTP_PORT',
  'HTTPS_PORT',
  'CERTS_DIR',
  'CADDY_METRICS_ADDRESS',
  'GRAFANA_PASSWORD',
  'COMPOSE_FILE',
  'COMPOSE_PROFILES'
])
  delete baseEnv[name];

function run(command: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(command, args, {
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit']
  });
}
const compose = (args: string[], env?: Record<string, string>) =>
  run(
    'docker',
    [
      'compose',
      '-p',
      'edgeroute-check',
      '--env-file',
      'docker/test/check.env',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker/test/compose.test.yml',
      ...args
    ],
    env
  );
const up = (env?: Record<string, string>) => compose(['up', '-d', '--build', '--wait'], env);

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${HTTP}${path}`, { headers, redirect: 'manual' });
const admin = (path: string, init: RequestInit = {}) => fetch(`${HTTP}/admin${path}`, { ...init, headers: { 'X-Admin-Key': ADMIN_KEY } });
const putConfig = (config: unknown) => admin('/config', { method: 'PUT', body: JSON.stringify(config) });
async function saveConfig(config: unknown) {
  const res = await putConfig(config);
  assert.equal(res.status, 200, `PUT /admin/config: ${await res.text()}`);
}

async function waitForHealth() {
  let last: unknown;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await get('/health');
      if (res.status === 200) return;
      last = res.status;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  assert.fail(`GET /health never answered 200: ${last}`);
}

const route = (prefix: string, extra: Record<string, unknown> = {}) => ({ prefix, target: BACKEND, hmacRequired: false, ...extra });
const config = {
  version: '1.0',
  strictReplay: true,
  routes: [
    route('/echo'),
    route('/cached', { cacheTtl: 30 }),
    route('/ws', { websocket: true, allowedOrigins: ['http://app.example.test'] }),
    route('/secure', { hmacRequired: true }),
    { prefix: '/lb', targets: [BACKEND, 'http://deadbackend:8080'], healthCheck: { path: '/health' }, hmacRequired: false }
  ]
};

/** Signed headers, as clients send them (see test/helpers.ts). */
function signed(path: string): Record<string, string> {
  const ts = String(Date.now());
  const nonce = randomUUID();
  const ua = 'docker-check';
  const token = createHmac('sha256', AUTH_SALT).update(`${ts}|GET|${path}||${ua}|${nonce}`).digest('hex');
  return { 'X-Auth-Token': token, 'X-Timestamp': ts, 'X-Nonce': nonce, 'X-Body-Hash': '', 'User-Agent': ua };
}

/** GET over HTTPS, trusting only the certificate authority `ca`. */
function getHttps(path: string, ca: Buffer): Promise<{ status?: number; organisation: unknown; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(`${HTTPS}${path}`, { ca, agent: false, timeout: 5000 }, res => {
      const organisation = (res.socket as TLSSocket).getPeerCertificate().subject.O;
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, organisation, body }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 5 s')));
    req.on('error', reject);
    req.end();
  });
}

/** Write a self-signed certificate for localhost into `dir`, named as docs/DOCKER.md expects. */
function makeCertificate(dir: string) {
  run('docker', [
    ...['run', '--rm', '-v', `${dir}:/out`, 'alpine/openssl:3.5.9'],
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
    ...['-subj', '/O=edgeroute-check/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
    ...['-keyout', '/out/privkey.pem', '-out', '/out/fullchain.pem']
  ]);
}

interface DataPoint {
  attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
}

const checks: Array<[string, () => Promise<void>]> = [
  ['health', waitForHealth],
  [
    'config is saved and survives a restart',
    async () => {
      await saveConfig(config);
      compose(['restart', 'edgeroute']);
      await waitForHealth();
      const history = (await (await admin('/config/history')).json()) as { history: Array<{ rev: number }> };
      assert.deepEqual(
        history.history.map(h => h.rev),
        [1]
      );
    }
  ],
  [
    'a spoofed client IP does not reach the backend',
    async () => {
      const res = await get('/echo/ip', { 'X-Forwarded-For': '203.0.113.99', 'CF-Connecting-IP': '203.0.113.99' });
      assert.equal(res.status, 200);
      const { headers } = (await res.json()) as { headers: Record<string, string> };
      assert.ok(!JSON.stringify(headers).includes('203.0.113.99'), JSON.stringify(headers));
      assert.equal(headers['cf-connecting-ip'], undefined);
      assert.equal(headers['x-forwarded-proto'], 'http');
    }
  ],
  [
    'a cacheTtl route answers 200',
    async () => {
      for (let i = 0; i < 2; i++) {
        const res = await get('/cached/x');
        assert.equal(res.status, 200);
        await res.text();
      }
    }
  ],
  [
    'responses are streamed',
    async () => {
      const res = await get('/echo/stream');
      assert.equal(res.status, 200);
      const at: number[] = [];
      for await (const _ of res.body as unknown as AsyncIterable<Uint8Array>) at.push(Date.now());
      const spread = at.at(-1)! - at[0]!;
      assert.ok(spread >= 700, `first and last chunk arrived ${spread} ms apart`);
    }
  ],
  [
    'WebSocket',
    async () => {
      const options = { headers: { Origin: 'http://app.example.test' } } as unknown as string[];
      const socket = new WebSocket(`${HTTP.replace('http', 'ws')}/ws/x`, options);
      try {
        const message = await new Promise<string>((resolve, reject) => {
          socket.onmessage = e => resolve(String(e.data));
          socket.onerror = () => reject(new Error('WebSocket failed'));
          setTimeout(() => reject(new Error('no message within 5 s')), 5000).unref();
        });
        assert.equal(message, 'hello');
      } finally {
        socket.close();
      }
    }
  ],
  [
    'strict replay',
    async () => {
      const headers = signed('/secure/x');
      assert.equal((await get('/secure/x', headers)).status, 200, 'first use');
      assert.equal((await get('/secure/x', headers)).status, 401, 'replay');
    }
  ],
  [
    'health checks mark a dead target down',
    async () => {
      const out = compose(['exec', '-T', 'edgeroute', 'curl', '-fsS', 'http://127.0.0.1:8788/']);
      const { down } = JSON.parse(out) as { down: string[] };
      assert.equal(down.length, 1, out);
      assert.ok(down[0]!.includes('deadbackend'), out);
    }
  ],
  [
    'success logs are written',
    async () => {
      const logs = compose(['logs', '--no-log-prefix', 'edgeroute']);
      assert.ok(
        logs.split('\n').some(l => l.includes('"matchedPrefix"') && l.includes('"status":200')),
        'no success log line'
      );
    }
  ],
  [
    'OpenTelemetry metrics are exported',
    async () => {
      compose(['exec', '-T', 'edgeroute', 'curl', '-fsS', 'http://127.0.0.1:8788/']); // the timer's call, now
      const sent = (await (await get('/echo/otlp')).json()) as {
        authorization?: string;
        body: { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ histogram: { dataPoints: DataPoint[] } }> }> }> };
      } | null;
      assert.ok(sent, 'the collector received nothing');
      assert.equal(sent.authorization, 'Bearer check-token');
      const seen = sent.body.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.histogram.dataPoints.map(p => {
        const attrs = Object.fromEntries(p.attributes.map(a => [a.key, a.value.stringValue ?? a.value.intValue]));
        return `${attrs['edgeroute.route']} ${attrs['http.response.status_code']}`;
      });
      for (const expected of ['/echo 200', '/secure 200', '/secure 401']) assert.ok(seen.includes(expected), `${expected} not in ${seen}`);
    }
  ],
  [
    'names that resolve to link-local or cloud metadata addresses are not connected to',
    async () => {
      const hosts = ['link.internal', 'cloud.internal']; // see docker/test/compose.test.yml
      await saveConfig({ version: '1.0', routes: hosts.map(host => route(`/${host}`, { target: `http://${host}` })) });
      for (const host of hosts) {
        const res = await fetch(`${HTTP}/${host}/x`, { signal: AbortSignal.timeout(5000) });
        assert.equal(res.status, 503, host);
      }
      const logs = compose(['logs', '--no-log-prefix', 'edgeroute']);
      for (const host of hosts) assert.ok(logs.includes(`connecting to ${host}:80 is not allowed`), host);
    }
  ],
  [
    'rate limit ignores spoofed addresses',
    async () => {
      await saveConfig({
        version: '1.0',
        routes: [route('/echo')],
        rateLimit: { enabled: true, requestsPerWindow: 3, windowSeconds: 3600 }
      });
      const statuses: number[] = [];
      for (let i = 1; i <= 5; i++) statuses.push((await get('/echo/limit', { 'X-Forwarded-For': `203.0.113.${i}` })).status);
      assert.deepEqual(statuses, [200, 200, 200, 403, 403]);
    }
  ],
  [
    'http targets: public hosts refused, all refused with the flag off',
    async () => {
      assert.equal((await putConfig({ routes: [route('/x', { target: 'http://backend.example.test' })] })).status, 400);
      up({ ALLOW_HTTP_TARGETS: '' });
      await waitForHealth();
      assert.equal((await putConfig({ routes: [route('/x')] })).status, 400);
    }
  ],
  [
    'your own certificate is served, and plain HTTP redirects',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'edgeroute-check-'));
      try {
        makeCertificate(dir);
        up({ CERTS_DIR: dir, SITE_ADDRESS: 'https://localhost', TLS_DIRECTIVE: 'tls /certs/fullchain.pem /certs/privkey.pem' });
        const ca = readFileSync(join(dir, 'fullchain.pem'));
        let res: Awaited<ReturnType<typeof getHttps>> | undefined;
        let last: unknown;
        for (let i = 0; i < 60 && res?.status !== 200; i++) {
          try {
            res = await getHttps('/echo/tls', ca);
            last = res.status;
          } catch (e) {
            last = e;
          }
          if (res?.status !== 200) await sleep(500);
        }
        assert.ok(res?.status === 200, `HTTPS never answered 200: ${last}`);
        assert.equal(res.organisation, 'edgeroute-check');
        const { headers } = JSON.parse(res.body) as { headers: Record<string, string> };
        assert.equal(headers['x-forwarded-proto'], 'https');
        assert.equal((await get('/health')).status, 308);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  ],
  [
    'monitoring is a file of its own, and Edgeroute and Caddy share no network with its stores',
    async () => {
      const names = compose(['--profile', '*', 'config', '--services']).trim().split(/\s+/).sort();
      assert.deepEqual(names, ['caddy', 'edgeroute', 'testbackend']);
      const { services } = JSON.parse(compose(['-f', 'docker-compose.monitoring.yml', 'config', '--format', 'json'])) as {
        services: Record<string, { networks: Record<string, unknown> }>;
      };
      // Loki and Prometheus have no login, and Edgeroute forwards requests: only Alloy bridges the two sides.
      const on = (name: string) => Object.keys(services[name]!.networks).sort().join();
      for (const name of ['edgeroute', 'caddy']) assert.equal(on(name), 'edge', name);
      for (const name of ['loki', 'prometheus', 'grafana']) assert.equal(on(name), 'monitoring', name);
      // `control` is for CaddyUI: Alloy reads Caddy's metrics from the admin port there.
      assert.equal(on('alloy'), 'control,edge,monitoring');
    }
  ],
  [
    "CaddyUI is local only, and Caddy's control port is on a network of its own",
    async () => {
      const caddyUi = ['-f', 'docker-compose.caddyui.yml'];
      compose([...caddyUi, 'config', '--quiet']); // works without monitoring
      const config = compose(['-f', 'docker-compose.monitoring.yml', ...caddyUi, 'config', '--format', 'json']);
      const { services } = JSON.parse(config) as {
        services: Record<
          string,
          {
            environment: Record<string, string>;
            networks: Record<string, { aliases?: string[] } | null>;
            ports?: { host_ip?: string }[];
            volumes: { source: string; target: string }[];
          }
        >;
      };
      const { caddy, caddyui, edgeroute } = services;
      assert.deepEqual(Object.keys(edgeroute!.networks), ['edge']);
      // Its first-run setup is open to whoever reaches it first, so nothing on Edgeroute's network may.
      assert.deepEqual(Object.keys(caddyui!.networks), ['control']);
      // The admin API has no login: Caddy listens for it on the name that exists on `control` only.
      assert.equal(caddy!.environment.CADDY_ADMIN, 'caddy-control:2019');
      assert.deepEqual(caddy!.networks.control?.aliases, ['caddy-control']);
      assert.equal(caddyui!.environment.CADDY_ADMIN_URL, 'http://caddy-control:2019');
      assert.deepEqual(
        caddyui!.ports?.map(port => port.host_ip),
        ['127.0.0.1']
      );
      // Its own config volume: the default setup's saved config would keep the admin API on loopback.
      assert.equal(caddy!.volumes.find(volume => volume.target === '/config')?.source, 'caddyui_caddy_config');
    }
  ],
  [
    'only Caddy publishes ports, and Docker files keep LF endings',
    async () => {
      const { services } = JSON.parse(compose(['config', '--format', 'json'])) as { services: Record<string, { ports?: unknown[] }> };
      assert.deepEqual(
        Object.keys(services).filter(name => services[name]!.ports?.length),
        ['caddy']
      );
      const attrs = run('git', ['check-attr', 'eol', 'docker/start.sh', 'docker/Caddyfile']);
      assert.equal(attrs.match(/eol: lf$/gm)?.length, 2, attrs);
    }
  ]
];

let current = 'start';
try {
  compose(['down', '-v', '--remove-orphans']);
  up();
  for (const [name, check] of checks) {
    current = name;
    await check();
    console.log(`ok - ${name}`);
  }
  console.log(`all ${checks.length} Docker checks passed`);
} catch (error) {
  console.error(`FAILED - ${current}:`, error);
  try {
    console.error(compose(['logs', '--tail', '200']));
  } catch {
    // nothing to show: the stack never started
  }
  process.exitCode = 1;
} finally {
  try {
    compose(['down', '-v', '--remove-orphans']);
  } catch {
    process.exitCode = 1;
  }
}
