# Self-hosted Docker Version Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `docker compose up` runs Edgeroute behind Caddy, with optional monitoring and CaddyUI, without changing the Cloudflare deployment.

**Architecture:** The existing Worker is bundled and run by `workerd`. A small Docker-only entry file adapts the headers Caddy sets and adds a health-check entry point. Config and Durable Object data live on a named volume as plain files.

**Tech Stack:** TypeScript, Hono, workerd 1.20261119.1 (from the lockfile), Docker Compose, Caddy, Grafana Alloy, Loki, Prometheus, Grafana, CaddyUI.

**Spec:** `docs/superpowers/specs/2026-11-30-docker-selfhost-design.md`

## Global Constraints

- All work is committed on branch `self-hosted`. Nothing is merged into `main` or pushed unless asked.
- No change in behaviour on Cloudflare. `wrangler.toml` is not edited (it holds an uncommitted change that is not ours; never stage it).
- Images: `caddy:2.11.9-alpine`, `grafana/alloy:v1.22.0`, `grafana/loki:3.7.11`, `prom/prometheus:v3.16.0`, `grafana/grafana:13.3.2`, `applegater/caddyui:v2.68.22`, build `node:24-bookworm-slim`, run `debian:bookworm-slim`.
- Only Caddy publishes ports on all interfaces. Grafana (3000) and CaddyUI (8081) bind `127.0.0.1`. Edgeroute publishes none. Caddy's control port is never published.
- The default `docker compose up` must not need monitoring or CaddyUI.
- No secret or certificate in git or in an image: `.env` and `certs/` are ignored by both.
- No new runtime dependency. Scripts are `.mts` or `.mjs` using only Node's standard library.
- One Edgeroute container. No response caching, no dashboards, no nginx.
- Test data uses `example.test` and `203.0.113.x`. Commits use the repository's local `user.email`; hooks are never skipped.
- Checks that must stay green: `pnpm test` (234 tests at the start), `pnpm typecheck`, `pnpm lint`, `pnpm format:check`. `pnpm types:check` already fails because of the uncommitted `wrangler.toml`; leave it.

## Review Focus

1. An `http://` target that only looks local, or points at cloud metadata (`http://[2001:4860:4860::8888]`, `http://134744072`, `http://localhost.example.com`, `http://metadata.google.internal`): refused. Task 1.
2. `ALLOW_HTTP_TARGETS` switched off while the stored config has `http://` targets: nothing is proxied and the log names the route. Task 1.
3. A Windows checkout giving shell and config files CRLF line endings: containers still start. Task 4.
4. Variables left empty in `.env`: behave as unset (all success logs kept, admin API disabled without a key). Tasks 3 and 4.
5. Monitoring started without `GRAFANA_PASSWORD`: Grafana refuses to start, never falls back to a default password. Task 6.

---

### Task 1: `http://` targets for local hosts

**Files:**
- Create: `src/targets.ts`, `test/targets.test.ts`
- Modify: `src/config.ts` (`Env`, `isHttps` and its two callers, `validateConfig`, `loadConfig`), `src/admin.ts:67,95`

**Interfaces:**
- Produces:
  - `isLocalHost(hostname: string): boolean` and `isAllowedTarget(u: unknown, allowHttp: boolean): boolean` in `src/targets.ts`
  - `validateConfig(raw: unknown, opts?: { allowHttpTargets?: boolean })` (return type unchanged)
  - `validationOptions(env: Env): { allowHttpTargets: boolean }` in `src/config.ts`, true only for `ALLOW_HTTP_TARGETS === 'true'`
  - `Env` gains `ALLOW_HTTP_TARGETS?: string` and `SELF_HOSTED?: string`

- [ ] **Step 1: Write the failing tests** in `test/targets.test.ts`

```ts
const cfg = (target: string) => ({ routes: [{ prefix: '/s', target }] });
const on = { allowHttpTargets: true };

it.each(['http://localhost:3000', 'http://app.localhost', 'http://api:8080', 'http://nas.local', 'http://host.docker.internal',
  'http://127.0.0.1', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.255.254', 'http://192.168.1.10',
  'http://[::1]:8080', 'http://[fd00::5]'])('accepts %s only with the flag', t => {
  expect(() => validateConfig(cfg(t), on)).not.toThrow();
  expect(() => validateConfig(cfg(t))).toThrow(/target must be https/);
});

it.each(['http://backend.example.test', 'http://localhost.example.com', 'http://203.0.113.5', 'http://172.32.0.1',
  'http://169.254.169.254', 'http://0.0.0.0', 'http://134744072', 'http://[2001:4860:4860::8888]', 'http://[fe80::1]',
  'http://[::ffff:10.0.0.1]', 'http://metadata', 'http://metadata.google.internal', 'ftp://api', 'not a url'])(
  'refuses %s even with the flag', t => expect(() => validateConfig(cfg(t), on)).toThrow(/target must be https/));
```

Also in that file, using `call` and `stubBackend` from `./helpers`:
  - `applies the rule to every entry of targets`: `targets: ['http://api:1', 'http://backend.example.test']` with the flag throws.
  - `proxies to a local http target when the flag is "true"`: `envOver: { ALLOW_HTTP_TARGETS: 'true' }` gives 200 and `calls[0].url` starts with `http://api:8080/`.
  - `serves nothing and logs the route when the flag is off`: same config, no flag: status 404, no backend call, and the `console.error` spy's arguments (stringified with `String`) contain `route /s`.
  - `admin PUT follows the flag`: `PUT /admin/config` with an `http://api` target returns 400 without the flag and 200 with it (`ADMIN_KEY` in `envOver`).

- [ ] **Step 2:** `pnpm exec vitest run test/targets.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `isLocalHost` takes a `URL.hostname` (already normalised by `URL`), drops a trailing dot, and checks in this order: bracketed IPv6 (only `::1` and `fc00::/7`); dotted IPv4 (only `127/8`, `10/8`, `172.16/12`, `192.168/16`); `metadata` and `metadata.google.internal` refused; then `localhost`, no dot, or a `.localhost`, `.local` or `.internal` suffix. Both validation call sites keep the message `target must be https`. `loadConfig` and both admin call sites pass `validationOptions(env)`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck && pnpm lint && pnpm format:check`. Expected: all pass.
- [ ] **Step 5: Commit** `Allow opt-in http targets on local hosts`

### Task 2: Router behaviour off Cloudflare

**Files:**
- Modify: `src/router.ts` (backend header block, `cache.match`)
- Test: `test/selfhost.test.ts`

**Interfaces:**
- Consumes: `Env.SELF_HOSTED` (Task 1)

- [ ] **Step 1: Write the failing tests**
  - `does not forward CF-Connecting-IP when self-hosted`: request header `CF-Connecting-IP: 203.0.113.9`, `envOver: { SELF_HOSTED: 'true' }`: backend has no `CF-Connecting-IP`, and `X-Forwarded-For` is `203.0.113.9`.
  - `keeps forwarding it otherwise`: no flag: backend `CF-Connecting-IP` is `203.0.113.9`.
  - `treats a failing cache lookup as a miss`: `vi.spyOn(caches.default, 'match')` and `'put'` both reject with `Error('No Cache was configured')`; a `cacheTtl` route returns 200 with the backend body.
- [ ] **Step 2:** `pnpm exec vitest run test/selfhost.test.ts`. Expected: first and third FAIL.
- [ ] **Step 3: Implement.** Delete the header after the strip list and before `route.headers` are applied, only when `SELF_HOSTED === 'true'`. Give `cache.match` a `.catch(() => undefined)`.
- [ ] **Step 4:** `pnpm test && pnpm typecheck && pnpm lint && pnpm format:check`. Expected: all pass.
- [ ] **Step 5: Commit** `Handle missing cache and client IP header when self-hosted`

### Task 3: Docker entry file

**Files:**
- Create: `docker/from-proxy.ts`, `docker/entry.ts`, `test/docker-entry.test.ts`
- Modify: `tsconfig.json` (include `docker/**/*.ts`), `biome.json` (include `docker/**`)

**Interfaces:**
- Consumes: default export and `ReplayGuard` from `src/index.ts`; `runHealthChecks(env)` from `src/health.ts`
- Produces:
  - `fromProxy(request: Request): Request` and `cleanEnv<T extends object>(env: T): T` in `docker/from-proxy.ts`
  - `docker/entry.ts` exports `ReplayGuard`, a default handler with `fetch`, and a named handler `cron` whose `fetch` runs the checks and returns `{ "down": string[] }`

- [ ] **Step 1: Write the failing tests**
  - `takes the client IP from the last X-Forwarded-For value`: XFF `198.51.100.1, 203.0.113.7` plus a client `CF-Connecting-IP: 203.0.113.200` gives `203.0.113.7`.
  - `removes CF-Connecting-IP without X-Forwarded-For`, also for an empty XFF value.
  - `uses https when X-Forwarded-Proto says so`: `http://h.example.test/a?b=1` becomes `https://h.example.test/a?b=1`; without the header it stays `http:`.
  - `keeps method, body and Upgrade header`.
  - `cleanEnv drops null and empty strings only`: `{ A: null, B: '', C: 'false', D: kvObject }` gives keys `C`, `D`.
  - `empty settings behave as unset`: through `entry.fetch` with `{ ...env, LOG_SUCCESS_SAMPLE: null, ADMIN_KEY: '' }`: a proxied 200 is logged, and `GET /admin/config` with `X-Admin-Key: ''` returns 401.
- [ ] **Step 2:** `pnpm exec vitest run test/docker-entry.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** both files. Both handlers pass `cleanEnv(env)` on.
- [ ] **Step 4:** `pnpm test && pnpm typecheck && pnpm lint && pnpm format:check`. Expected: all pass.
- [ ] **Step 5: Commit** `Add Docker entry for the Worker`

### Task 4: Image, Compose, Caddy over HTTP, and the end-to-end check

**Files:**
- Create: `docker/Dockerfile`, `docker/config.capnp`, `docker/start.sh`, `docker/Caddyfile`, `docker-compose.yml`, `.env.example`, `.dockerignore`, `.gitattributes`, `docker/test/compose.test.yml`, `docker/test/check.env`, `docker/test/backend.mjs`, `scripts/docker-check.mts`
- Modify: `.gitignore` (`.env`, `certs/`), `package.json` (`"docker:check": "node scripts/docker-check.mts"`)

**Interfaces:**
- Consumes: `docker/entry.ts` (Task 3)
- Produces: Compose project name `edgeroute`; services `edgeroute` (port 8787, health loop on `127.0.0.1:8788`) and `caddy` (metrics on `:2020`); network `edge`; variables `SITE_ADDRESS` (default `:80`), `TLS_DIRECTIVE`, `HTTP_PORT` (80), `HTTPS_PORT` (443), `CERTS_DIR` (`./certs`), plus every setting listed in the spec

- [ ] **Step 1: Write the check** (`scripts/docker-check.mts`, the test backend and the test overlay). It runs `docker compose -p edgeroute-check --env-file docker/test/check.env -f docker-compose.yml -f docker/test/compose.test.yml up -d --build --wait` with `HTTP_PORT=18080`, `HTTPS_PORT=18443`, `ADMIN_KEY`, `AUTH_SALT`, `ALLOW_HTTP_TARGETS=true`, and always ends with `down -v`. On failure it prints the container logs and exits 1. The overlay adds service `testbackend` (`node:24-bookworm-slim` running `backend.mjs` on 8080: headers echoed as JSON, `/stream` sending 3 chunks 500 ms apart, a WebSocket that sends `hello`). All requests go to `http://localhost:18080`. Assertions, one named check each:
  1. `GET /health` is 200 (retry up to 30 s).
  2. Admin PUT of the test config is 200; after `compose restart edgeroute`, history still lists revision 1.
  3. Sent `X-Forwarded-For` and `CF-Connecting-IP` of `203.0.113.99`: backend sees neither value, no `cf-connecting-ip`, and `x-forwarded-proto` `http`.
  4. A `cacheTtl: 30` route is 200 twice.
  5. The first `/stream` chunk arrives at least 700 ms before the last.
  6. WebSocket route (`allowedOrigins: ['http://app.example.test']`) delivers `hello`.
  7. `strictReplay: true` with an `hmacRequired` route: a signed GET is 200, the same headers again are 401 (sign as `test/helpers.ts` does).
  8. A route with targets `testbackend:8080` and `deadbackend:8080` and `healthCheck`: `compose exec edgeroute curl -fsS http://127.0.0.1:8788/` lists only the dead one under `down`.
  9. Edgeroute logs contain a JSON line with `"matchedPrefix"` and `"status":200` (`LOG_SUCCESS_SAMPLE` empty).
  10. Rate limit `requestsPerWindow: 3, windowSeconds: 3600`: five requests, each with a different spoofed `X-Forwarded-For`, give `200,200,200,403,403`.
  11. PUT with target `http://backend.example.test` is 400. After `up -d` again with `ALLOW_HTTP_TARGETS=` empty, PUT with `http://testbackend:8080` is 400.
  12. `docker compose config --format json` shows published ports on `caddy` only, and `git check-attr eol docker/start.sh docker/Caddyfile` reports `lf`.
- [ ] **Step 2:** `pnpm docker:check`. Expected: FAIL (no compose file).
- [ ] **Step 3: Write the image and runtime files.**
  - `Dockerfile` (context: repository root). Build stage: `pnpm@11.9.0`, `pnpm install --frozen-lockfile`, `pnpm exec wrangler deploy docker/entry.ts --dry-run --outdir /out`, copy the `workerd` binary from `@cloudflare/workerd-linux-*` (works for amd64 and arm64). Run stage: `ca-certificates`, `curl`, user 10001 owning `/data/kv` and `/data/do`, `HEALTHCHECK` on `http://127.0.0.1:8787/health`.
  - `config.capnp`: sockets `*:8787` (default entry) and `127.0.0.1:8788` (`cron`); `PROXY_CONFIG` on a writable disk service; `REPLAY` namespace with class `ReplayGuard`, `uniqueKey = "edgeroute-replay"`, `enableSql = true`, local disk storage; text binding `SELF_HOSTED = "true"`; every other setting `fromEnvironment`; `compatibilityDate = "2026-11-01"`; outbound network `allow = ["public", "private"]`, `deny = ["169.254.0.0/16", "fe80::/10"]`, `trustBrowserCas = true`.
  - `start.sh`: a loop calling the cron socket every 60 s (printing a JSON error line when it fails), then `exec workerd serve ... --verbose`.
  - `.gitattributes`: `docker/** text eol=lf`.
  - `.dockerignore`: allow-list style (`*`, then `!` for `src`, `docker`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `wrangler.toml`).
- [ ] **Step 4: Write `docker-compose.yml`, `Caddyfile`, `.env.example`.** Edgeroute: `init: true`, volume `edgeroute_data:/data`, `extra_hosts: host.docker.internal:host-gateway`, settings as `NAME: ${NAME:-}`. Caddy waits for Edgeroute to be healthy, mounts `${CERTS_DIR:-./certs}:/certs:ro` and its data volumes, and receives `SITE_ADDRESS` and `TLS_DIRECTIVE`. Both: `restart: unless-stopped`, `json-file` logs with `max-size: 10m`, `max-file: "3"`. Caddyfile:

```
{
	admin localhost:2019
	metrics
}
{$SITE_ADDRESS::80} {
	{$TLS_DIRECTIVE}
	# Limit the admin API to your own addresses:
	# @outside { path /admin /admin/*; not remote_ip 203.0.113.0/24 }
	# respond @outside 403
	reverse_proxy edgeroute:8787
}
:2020 {
	metrics /metrics
}
```

- [ ] **Step 5:** `pnpm docker:check`. Expected: all 12 checks pass. Then `pnpm test && pnpm lint && pnpm format:check`.
- [ ] **Step 6: Commit** `Run Edgeroute in Docker behind Caddy`

### Task 5: Your own certificate, and CI

**Files:**
- Modify: `scripts/docker-check.mts`, `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: the check and variables from Task 4

- [ ] **Step 1: Add checks.** Create a throwaway certificate (CN and SAN `localhost`, organisation `edgeroute-check`) with the `alpine/openssl` image into a new temporary directory. Run `up -d --wait` with `CERTS_DIR` set to it, `SITE_ADDRESS=https://localhost`, `TLS_DIRECTIVE=tls /certs/fullchain.pem /certs/privkey.pem`. Assert: an HTTPS request to `localhost:18443` trusting that certificate succeeds; the peer certificate's `subject.O` is `edgeroute-check`; the backend sees `x-forwarded-proto: https`; `http://localhost:18080/health` answers 308. Delete the directory afterwards.
- [ ] **Step 2:** `pnpm docker:check`. Expected: all checks pass. If a new one fails, fix Compose or the Caddyfile, not the assertion.
- [ ] **Step 3: Add CI job** `docker` to `ci.yml`: checkout, Node 24, `node scripts/docker-check.mts`. Add `self-hosted` to the workflow's `push.branches`, beside `main`. Leave `deploy.yml` alone: this branch never deploys to Cloudflare.
- [ ] **Step 4: Commit** `Check own-certificate mode and run the Docker check in CI`

### Task 6: Monitoring profile

**Files:**
- Create: `docker/monitoring/config.alloy`, `docker/monitoring/loki.yml`, `docker/monitoring/grafana-datasources.yml`
- Modify: `docker-compose.yml`, `.env.example` (`GRAFANA_PASSWORD=`)

**Interfaces:**
- Consumes: project name, `caddy:2020`
- Produces: profile `monitoring`; services `alloy`, `loki`, `prometheus`, `grafana`; network `monitoring` (joined by `caddy`); data source uids `loki`, `prometheus`; log label `service`; variable `CADDY_METRICS_ADDRESS` (default `caddy:2020`) read by Alloy

- [ ] **Step 1: Add the services.** Alloy: Docker socket read-only, discovery limited to this Compose project, `service` label from the Compose service name, logs to Loki, scrape of `CADDY_METRICS_ADDRESS` sent by remote write. Loki: single process, filesystem storage, retention `168h`. Prometheus: `--web.enable-remote-write-receiver`, retention `15d`. Grafana: `127.0.0.1:3000`, provisioned data sources, and a start command that exits with `Set GRAFANA_PASSWORD in .env` when the password is empty. Interpolate it as `${GRAFANA_PASSWORD:-}` so the default setup still starts without it. Named volumes for the three stores.
Added 2026-12-01 (Edgeroute now exports OTLP metrics, see `docker/otel.ts`): Alloy also receives OTLP/HTTP on `4318` and remote-writes it to Prometheus; `edgeroute` joins network `monitoring`; document `OTEL_EXPORTER_OTLP_ENDPOINT=http://alloy:4318` in `.env.example`. Step 3 also expects a non-empty result for `edgeroute_request_duration_seconds_count`.

- [ ] **Step 2: Verify the guard.** With `GRAFANA_PASSWORD` empty: `docker compose --profile monitoring up -d`, then `docker compose logs grafana`. Expected: the message above, container not running.
- [ ] **Step 3: Verify data.** With a password set and a few requests sent, after 30 s both commands return a non-empty `result`:

```bash
curl -s -G -u admin:$GRAFANA_PASSWORD http://127.0.0.1:3000/api/datasources/proxy/uid/loki/loki/api/v1/query_range --data-urlencode 'query={service="edgeroute"}'
curl -s -G -u admin:$GRAFANA_PASSWORD http://127.0.0.1:3000/api/datasources/proxy/uid/prometheus/api/v1/query --data-urlencode 'query=caddy_http_requests_total'
```

- [ ] **Step 4:** `docker compose --profile monitoring down`, then `pnpm docker:check`. Expected: pass.
- [ ] **Step 5: Commit** `Add optional monitoring stack`

### Task 7: CaddyUI add-on

**Files:**
- Create: `docker-compose.caddyui.yml`

**Interfaces:**
- Consumes: services `caddy`, `edgeroute`, `alloy`

- [ ] **Step 1: Write the override.** `caddy`: the `--resume` start command from the CaddyUI README (it creates an empty `autosave.json` on first start), `CADDY_ADMIN: 0.0.0.0:2019`, extra network `control`. `caddyui`: pinned image, `127.0.0.1:8081:8080`, volume `caddyui_data:/data`, `CADDY_ADMIN_URL: http://caddy:2019`, `CADDYUI_SYNC_ON_START: "1"`, `${CERTS_DIR:-./certs}:/certs:ro`, networks `control` and `edge` (so its upstream checks can reach Edgeroute). `alloy`: `CADDY_METRICS_ADDRESS: caddy:2019`, network `control`.
- [ ] **Step 2: Verify by hand.** `docker compose -f docker-compose.yml -f docker-compose.caddyui.yml up -d --build --wait`. Expected: `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8081/` is 200, 302 or 303. Complete first-run setup, add a proxy host `localhost` to `edgeroute:8787` without forced HTTPS, then `curl -i http://localhost/health` is 200. `docker compose ... restart caddy` keeps it working. Creating the admin account needs a password: use a throwaway one and finish with `down -v`.
- [ ] **Step 3: Commit** `Add optional CaddyUI`

### Task 8: Documentation

**Files:**
- Create: `docs/DOCKER.md`
- Modify: `README.md` (short Docker section and table row), `docs/README.md` (index row)

- [ ] **Step 1: Write `docs/DOCKER.md`** with commands for: quick start; HTTP, automatic HTTPS and your certificate (renewal: replace files, then `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --force`); loading and rolling back config through the admin API; `.env` reference, with `AUTH_KEYS` quoted in single quotes; local backends (`ALLOW_HTTP_TARGETS`, `host.docker.internal`; `localhost` means the container itself); monitoring (socket access warning, no dashboards yet); CaddyUI (control port reachable by containers on Caddy's networks, certificates, metrics switch); client IP behind another proxy (`header_up X-Forwarded-For {client_ip}` with `trusted_proxies`) and on Docker Desktop (visitors may share one address, so they share a rate limit); limits against Cloudflare (no caching, one container, no Analytics Engine); OpenTelemetry metrics (link to `docs/METRICS.md`); backup of the `edgeroute_data` volume; upgrade.
- [ ] **Step 2: Verify** every command in the quick start and config sections by running it on a clean `docker compose up`, then `down -v`. Run `pnpm check:forbidden`. Expected: no output.
- [ ] **Step 3: Commit** `Document the Docker setup`
