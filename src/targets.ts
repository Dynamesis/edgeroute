/** Which backend URLs a config may use. */

/** `hostname` as `new URL()` normalises it (IPv4 dotted decimal, IPv6 compressed in brackets). */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.replace(/\.$/, '');
  // Loopback and unique local (fc00::/7) only.
  if (h.startsWith('[')) return h === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(h);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // Cloud metadata services answer to names that otherwise look local.
  if (h === 'metadata' || h === 'metadata.google.internal') return false;
  return h === 'localhost' || !h.includes('.') || /\.(localhost|local|internal)$/.test(h);
}

/** `https` always; plain `http` only for a local host, and only when `allowHttp` is set (self-hosted). */
export function isAllowedTarget(u: unknown, allowHttp: boolean): boolean {
  try {
    if (typeof u !== 'string') return false;
    const { protocol, hostname } = new URL(u);
    return protocol === 'https:' || (allowHttp && protocol === 'http:' && isLocalHost(hostname));
  } catch {
    return false;
  }
}
