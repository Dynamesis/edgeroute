# Duplicate request replay (`idempotencyTtl`)

Set `idempotencyTtl` (seconds, 60 to 86400) on a route so an identical `POST`, `PUT` or `PATCH` within that time gets the first response back instead of reaching the backend again.

```json
{ "prefix": "/orders", "target": "https://backend.example.test", "hmacRequired": false, "idempotencyTtl": 300 }
```

How it works:
- The key is a SHA-256 of the method, the full client URL (path and query) and the body. Anything different (a changed body, another query string, `PUT` instead of `POST`) is a new request.
- The first response is stored in the existing KV namespace (`idem:<hash>` keys, expiring after `idempotencyTtl`; 60 s is the smallest expiry KV accepts). No new binding.
- A repeat returns the stored response with `X-Idempotent-Replay: true`. It still passes the blocklist, rate limit, Turnstile, HMAC and origin checks, gets the current CORS headers and its own `X-Request-Id`, and is logged and counted with `auditType: IDEMPOTENT_REPLAY`.

What is stored: only `2xx` responses of 1 MB or less with a `Content-Length`, and none with `Set-Cookie`, a `Vary` other than `Accept-Encoding`, or `Cache-Control` of `private`, `no-store`, `no-cache` or a zero lifetime. Requests with a body over 1 MB or without a declared `Content-Length` are not hashed and proxy as usual.

Limits, read before enabling:
- **The caller is not part of the key.** Two different callers sending the same method, URL and body get the same stored response. Enable it only on routes whose response does not depend on who is asking.
- **KV is eventually consistent.** Two duplicates sent at the same moment, or from different locations, can both reach the backend. This is a best-effort shield against retries, not a lock.
- The admin cache flush does not clear these entries; they expire on their own.
