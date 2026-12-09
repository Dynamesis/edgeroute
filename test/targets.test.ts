import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig, type ProxyConfig } from '../src/config';
import { call, stubBackend } from './helpers';

const cfg = (target: string) => ({ routes: [{ prefix: '/s', target }] });
const stored = cfg('http://api:8080') as unknown as ProxyConfig;
const on = { allowHttpTargets: true };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('http targets', () => {
  it.each([
    'http://localhost:3000',
    'http://app.localhost',
    'http://api:8080',
    'http://nas.local',
    'http://host.docker.internal',
    'http://127.0.0.1',
    'http://10.1.2.3',
    'http://172.16.0.1',
    'http://172.31.255.254',
    'http://192.168.1.10',
    'http://[::1]:8080',
    'http://[fd00::5]'
  ])('accepts %s only with the flag', t => {
    expect(() => validateConfig(cfg(t), on)).not.toThrow();
    expect(() => validateConfig(cfg(t))).toThrow(/target must be https/);
  });

  it.each([
    'http://backend.example.test',
    'http://localhost.example.com',
    'http://203.0.113.5',
    'http://172.32.0.1',
    'http://169.254.169.254',
    'http://0.0.0.0',
    'http://134744072',
    'http://[2001:4860:4860::8888]',
    'http://[fe80::1]',
    'http://[::ffff:10.0.0.1]',
    'http://metadata',
    'http://metadata.google.internal',
    'http://metadata.internal',
    'http://instance-data',
    'http://instance-data.ec2.internal',
    'http://[fd00:ec2::254]',
    'http://[fd20:ce::254]',
    'ftp://api',
    'not a url'
  ])('refuses %s even with the flag', t => {
    expect(() => validateConfig(cfg(t), on)).toThrow(/target must be https/);
  });

  it('applies the rule to every entry of targets', () => {
    const both = { routes: [{ prefix: '/s', targets: ['http://api:1', 'http://backend.example.test'] }] };
    expect(() => validateConfig(both, on)).toThrow(/target must be https/);
  });

  it('proxies to a local http target when the flag is "true"', async () => {
    const calls = stubBackend();
    const res = await call('/s/x', {}, { config: stored, envOver: { ALLOW_HTTP_TARGETS: 'true' } });
    expect(res.status).toBe(200);
    expect(calls[0]!.url.startsWith('http://api:8080/')).toBe(true);
  });

  it('serves nothing and logs the route when the flag is off', async () => {
    const calls = stubBackend();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('/s/x', {}, { config: stored });
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
    expect(error.mock.calls.flat().map(String).join(' ')).toContain('route /s');
  });

  it('admin PUT follows the flag', async () => {
    const put = (envOver: Record<string, string>) =>
      call(
        '/admin/config',
        { method: 'PUT', headers: { 'X-Admin-Key': 'adm' }, body: JSON.stringify(cfg('http://api:8080')) },
        { envOver: { ADMIN_KEY: 'adm', ...envOver } }
      );
    expect((await put({})).status).toBe(400);
    expect((await put({ ALLOW_HTTP_TARGETS: 'true' })).status).toBe(200);
  });
});
