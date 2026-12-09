# Changelog

## v1.1.0

- Docker self-host with workerd and Caddy, optional CaddyUI, optional Prometheus/Grafana monitoring (separate Compose files).
- `idempotencyTtl`: per-route replay of the stored response for an identical POST/PUT/PATCH (method, URL, body), kept in KV. Off by default; the caller is not part of the key, see `docs/IDEMPOTENCY.md`.

## v1.0.0

First release. Everything built before it is summarised in `docs/archive/PRE_V1_HISTORY.md`.
