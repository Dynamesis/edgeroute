# Design: self-hosted Edgeroute in Docker

Date: 2026-11-30. Status: approved.

## Intent

Run Edgeroute on your own server with Docker, behind Caddy, with your own TLS certificate if you provide one, and with a monitoring stack for realtime status. The Cloudflare Workers deployment keeps working from the same source.

## Goals

- `docker compose up` starts Edgeroute behind Caddy.
- Plain HTTP for local use when nothing is configured; HTTPS with your certificate files, or automatically for a domain.
- Local backends may use plain `http://`, when you switch it on.
- Routing, request signing, device keys, strict replay, rate limits, failover, health checks, WebSockets, streaming and the admin API behave as on Cloudflare.
- Optional monitoring: Grafana Alloy, Loki, Prometheus and Grafana.
- Optional CaddyUI for managing Caddy in a browser.
- OpenTelemetry metrics from Edgeroute over OTLP/HTTP, off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set (added 2026-12-01; see [METRICS.md](../../METRICS.md#self-hosted-docker-opentelemetry)).

## Not in this version

- Edgeroute dashboards (agreed: later). Monitoring ships with data sources only, so you query logs and metrics in Grafana's Explore view until then.
- nginx or OpenResty setups, and any Lua rewrite.
- Response caching (`cacheTtl`). Such routes work, uncached.
- More than one Edgeroute container. Rate limits, circuit breakers and stored state are per instance.
- Analytics Engine metrics (Cloudflare only).
- Kubernetes manifests and published images.

## Would count as failure

- Behaviour changes on the Cloudflare deployment.
- A visitor can set the IP address that rate limiting sees.
- Edgeroute or Caddy's control port is reachable from outside the host.
- A secret or certificate ends up in git or in the image.
- The default setup needs the monitoring stack or CaddyUI to run.

## Approaches

| Runtime | Trade-off | Result |
|---|---|---|
| **A. `workerd`**, Cloudflare's open-source runtime | Same runtime family as production; needs config storage, a timer and cache handling | **Chosen** |
| B. Node.js server | Familiar, but WebSockets and request forwarding need porting, and two behaviours to maintain | Rejected |
| C. `wrangler dev` in a container | Almost no code, but it is a development tool | Rejected |

| Front proxy | Trade-off | Result |
|---|---|---|
| **Caddy** | Short config, automatic HTTPS or your certificate, WebSockets and streaming by default | **Chosen** |
| nginx / OpenResty | Good if already in use; more configuration | Not built |
| Logic rewritten in OpenResty Lua | A second implementation of every security check | Rejected |

## Tested before writing this

A throwaway build ran `workerd` 1.20261119.1 in Docker (`node:24-slim`).

Worked: config storage in a plain directory (kept across a restart), config history through the admin API, strict replay (Durable Object on local disk), health checks through a second internal entry point, rate limiting by forwarded IP, streaming, WebSockets, an HTTPS backend signed by a private CA, JSON logs on standard output (`--verbose`, mixed with some runtime messages).

Needs fixing:

1. Any route with `cacheTtl` returned 500 (`No Cache was configured`).
2. `CF-Connecting-IP` reached the backend, and a Cloudflare-hosted backend answered 403 because of it.
3. Backends were told `X-Forwarded-Proto: http`, because TLS ends at Caddy.

Not tested: Caddy in front, own certificate, monitoring, CaddyUI, arm64.

## Parts

### Edgeroute container

- Multi-stage image. Build: bundle with the locked dependencies. Run: the `workerd` binary, the bundle, CA certificates, a non-root user. No Node.js needed at run time unless the builder finds a reason.
- A small entry file for Docker wraps the existing Worker:
  - Sets `CF-Connecting-IP` from the last `X-Forwarded-For` value, replacing anything the client sent; removes it when there is no forwarded value.
  - Treats the request as `https` when `X-Forwarded-Proto` says so.
  - Exposes a second internal entry point that runs the health checks. A loop in the container calls it every 60 seconds; it listens on loopback only.
- Config storage: a disk directory bound as `PROXY_CONFIG`. Durable Object storage: another directory. Both on a named volume.
- Settings come from environment variables: `ADMIN_KEY`, `AUTH_SALT`, `AUTH_KEYS`, `TURNSTILE_SECRET_KEY`, `BACKEND_SECRET`, `BACKEND_SECRET_HEADER`, `ALLOW_HTTP_TARGETS`, `REQUEST_TIMEOUT`, `CACHE_TTL`, `LOG_SUCCESS_SAMPLE`. An unset variable must behave as it does on Cloudflare; in particular, unset `LOG_SUCCESS_SAMPLE` logs everything.
- No published ports. Container health check on `GET /health`.
- Backends on private networks are allowed.

### Changes to shared code

Kept minimal, each with a test, none changing Cloudflare behaviour:

- A failed cache lookup counts as a miss instead of failing the request.
- When a self-hosted flag is set, `CF-Connecting-IP` is not forwarded to backends.
- Plain `http://` backends are accepted only when `ALLOW_HTTP_TARGETS=true` and the host is local: `localhost` or `*.localhost`, a name without a dot (such as a Docker service), `*.local`, `*.internal`, or a private or loopback IP address. Link-local addresses and all other hosts still need `https`. The flag is off by default and never set on Cloudflare. The same rule applies on loading and saving config.

### Caddy (default)

- Pinned official image. Only Caddy publishes ports (80, 443).
- Caddyfile driven by two `.env` settings, the site address and an optional TLS line:
  - nothing set: plain HTTP on port 80, for local use;
  - a domain: Caddy gets a certificate automatically;
  - a domain and `tls /certs/fullchain.pem /certs/privkey.pem`: your files. To renew, replace them and reload Caddy.
- `./certs` mounted read-only and git-ignored.
- Metrics on a separate internal-only listener; the control port stays on loopback.
- A commented example that limits `/admin/*` to chosen IP addresses.
- If another proxy sits in front of Caddy, document how to pass the real client IP.

### CaddyUI (optional, extra compose file)

- Version pinned, 2.68.21 or later.
- Changes Caddy to load its config from CaddyUI instead of the Caddyfile. You add the proxy host (`edgeroute:8787`) in its interface.
- Its interface is published on `127.0.0.1` only.
- Caddy's control port is then open on the internal Docker networks. Keep it on a network shared with CaddyUI for that purpose and document that other containers on Caddy's networks can reach it.

### Monitoring (optional, compose profile `monitoring`)

- Alloy collects this project's container logs and Caddy's metrics, and sends them to Loki and Prometheus. Grafana has both as ready-made data sources.
- Grafana on `127.0.0.1` only, password required from `.env`.
- Alloy needs the Docker socket to read logs. That is powerful access to the host, so document it.
- Pinned image versions, limited retention.
- With CaddyUI, Caddy metrics are switched on from CaddyUI.

### Documentation and repository

- `docs/DOCKER.md`: start, certificates, loading and updating config through the admin API, add-ons, backup of the volume, upgrade.
- `.gitignore` and `.dockerignore` exclude `.env` and `certs/`. Ship `.env.example` with placeholders.

## Done when

An automated Docker check passes, locally and in CI, against a test backend: health; config saved and kept after restart; a spoofed client IP is ignored; rate limit applies; backend sees `https` and no `CF-Connecting-IP`; a `cacheTtl` route answers 200; streaming and WebSocket work; a dead target is marked down; success logs appear; plain HTTP works with nothing set; your-certificate mode serves the given certificate; an `http://` backend is refused with the flag off, and a public `http://` host is refused with it on. Existing tests, type check and lint pass. The monitoring profile shows logs in Loki and a Caddy metric in Prometheus, and CaddyUI starts and reaches Edgeroute (checked by hand).

## My calls (correct any)

Caddy only; no caching; one instance; the 60-second loop inside the container; plain HTTP when nothing is set; `http://` backends limited to local hosts; CaddyUI as an extra compose file and monitoring as a profile; localhost-only admin interfaces.

## Left to the builder

File layout under `docker/`, base images, how the test backend's certificate is trusted, retention periods, CI job layout.
