// Duplicate-request replay (opt-in per route with `idempotencyTtl`). The key is a SHA-256 of method, full client URL
// (path and query) and body. The first 2xx response is kept in KV; an identical request within the TTL gets it back
// without calling the backend. KV is eventually consistent, so two duplicates sent at the same moment can both reach the backend.
const PREFIX = 'idem:';
const SKIP_HEADERS = ['set-cookie', 'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'x-request-id'];

interface Stored {
  status: number;
  headers: Array<[string, string]>;
  body: string; // base64
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');

export async function idemKey(method: string, url: string, body: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`${method}\n${url}\n`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return PREFIX + hex(await crypto.subtle.digest('SHA-256', all));
}

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)); // ponytail: spread is fine under the 1 MB body cap
const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/** The stored response, or undefined on a miss or any KV problem (a failing store is a miss, never an error). */
export async function idemLoad(kv: KVNamespace, key: string): Promise<Response | undefined> {
  try {
    const v = await kv.get<Stored>(key, 'json');
    if (!v) return undefined;
    const body = v.status === 204 || v.status === 205 ? null : fromB64(v.body);
    return new Response(body, { status: v.status, headers: v.headers });
  } catch {
    return undefined;
  }
}

export async function idemStore(kv: KVNamespace, key: string, res: Response, ttl: number): Promise<void> {
  try {
    const bytes = new Uint8Array(await res.arrayBuffer());
    const headers = [...res.headers].filter(([k]) => !SKIP_HEADERS.includes(k.toLowerCase()));
    const value: Stored = { status: res.status, headers, body: toB64(bytes) };
    await kv.put(key, JSON.stringify(value), { expirationTtl: ttl });
  } catch {
    /* not stored: the next duplicate just reaches the backend */
  }
}
