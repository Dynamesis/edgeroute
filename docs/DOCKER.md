# Self-hosting with Docker

Edgeroute on the Workers runtime (`workerd`), behind Caddy. The Cloudflare deployment is separate and unchanged. Commands are for a Linux or macOS shell, run from the repository root. You need Docker with Compose.

## Quick start

```bash
cp .env.example .env
sed -i.bak "s/^ADMIN_KEY=.*/ADMIN_KEY=$(openssl rand -hex 32)/; s/^AUTH_SALT=.*/AUTH_SALT=$(openssl rand -hex 32)/" .env && rm .env.bak
sed -i.bak "s/^HTTP_PORT=.*/HTTP_PORT=127.0.0.1:80/; s/^HTTPS_PORT=.*/HTTPS_PORT=127.0.0.1:443/" .env && rm .env.bak
docker compose up -d --build --wait
curl -i http://localhost/health
```

Then [load a config](#config). Until you do, only `/health` and the admin API are useful.

This is plain HTTP on port 80, reachable from this machine only. With `HTTP_PORT` and `HTTPS_PORT` empty, the ports are open on every network interface, and over plain HTTP the admin key travels unencrypted: set up [HTTPS](#https) before opening them.

```bash
docker compose logs -f edgeroute     # one JSON line per request
docker compose down                  # stop; the config is kept
```

## Config

The routing config is saved through the admin API, which validates it first and keeps the last 20 revisions. The format is in [CONFIGURATION](CONFIGURATION.md).

```bash
ADMIN_KEY=$(grep '^ADMIN_KEY=' .env | cut -d= -f2-)

cat > config.json <<'EOF'
{ "version": "1.0", "routes": [{ "prefix": "/", "target": "https://example.com", "hmacRequired": false }] }
EOF

curl -X PUT http://localhost/admin/config -H "X-Admin-Key: $ADMIN_KEY" --data-binary @config.json
curl http://localhost/admin/config -H "X-Admin-Key: $ADMIN_KEY"           # the live config and its revision
curl http://localhost/admin/config/history -H "X-Admin-Key: $ADMIN_KEY"
curl -X POST http://localhost/admin/config/rollback -H "X-Admin-Key: $ADMIN_KEY" -d '{"rev":1}'
```

Add `-H "If-Match: <rev>"` to the PUT to be refused (412) if someone saved in between. All calls and errors: [OPERATIONS](OPERATIONS.md#versioned-config-api). The `wrangler kv` commands there are for Cloudflare only.

To limit `/admin/*` to your own addresses, uncomment the example in [`docker/Caddyfile`](../docker/Caddyfile), then `docker compose up -d --force-recreate caddy`.

## Settings (`.env`)

An empty value means unset. Apply a change with `docker compose up -d`.

| Name | Default | Meaning |
|---|---|---|
| `SITE_ADDRESS` | `:80` | A domain name turns on HTTPS |
| `TLS_DIRECTIVE` | none | For [your own certificate](#https) |
| `HTTP_PORT`, `HTTPS_PORT` | `80`, `443` on every interface | May include an address: `127.0.0.1:8080` |
| `CERTS_DIR` | `./certs` | Mounted read-only at `/certs` |
| `ADMIN_KEY` | none | Needed for the admin API |
| `AUTH_SALT` | none | Signing key for [HMAC](hmac/HMAC_TOKEN_GUIDE.md) routes |
| `AUTH_KEYS` | none | More [signing keys](KEY_ROTATION.md) as JSON, in single quotes: `AUTH_KEYS='{"key-1":"change-me"}'` |
| `TURNSTILE_SECRET_KEY` | none | Turnstile |
| `BACKEND_SECRET`, `BACKEND_SECRET_HEADER` | none, `X-Proxy-Secret` | [Backend lockdown](BACKEND_LOCKDOWN.md) |
| `ALLOW_HTTP_TARGETS` | off | `true` allows [local `http://` backends](#local-backends) |
| `REQUEST_TIMEOUT` | `120000` | Backend timeout, ms |
| `CACHE_TTL` | `60000` | Config cache freshness, ms |
| `LOG_SUCCESS_SAMPLE` | `1` | Share of successful requests logged, 0 to 1 |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | off | [OpenTelemetry metrics](#metrics) |
| `GRAFANA_PASSWORD` | none | Required for [monitoring](#monitoring) |

## HTTPS

To serve other machines, first empty the two port settings that the quick start filled in (`HTTP_PORT=` and `HTTPS_PORT=`).

**Automatic certificate.** Point the domain's DNS at the server, make ports 80 and 443 reachable from the internet, and set:

```bash
SITE_ADDRESS=proxy.example.com
```

**Your own certificate.** Put the files in `./certs` (git-ignored) and set:

```bash
SITE_ADDRESS=proxy.example.com
TLS_DIRECTIVE=tls /certs/fullchain.pem /certs/privkey.pem
```

To renew, replace the files and reload Caddy:

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --force
```

## Client IP addresses

Rate limiting counts per client IP, taken from Caddy. What a visitor sends in `X-Forwarded-For` or `CF-Connecting-IP` is ignored.

- **Another proxy or load balancer in front of Caddy:** every visitor would appear as that proxy. Edit `docker/Caddyfile`: add the `servers` block to the options at the top, and the `header_up` line to `reverse_proxy`:

  ```
  {
  	admin localhost:2019
  	metrics
  	servers {
  		# The address of the proxy in front, nothing wider: it is believed about who the visitor is.
  		trusted_proxies static 203.0.113.10/32
  		trusted_proxies_strict
  	}
  }
  ```

  ```
  	reverse_proxy edgeroute:8787 {
  		header_up X-Forwarded-For {client_ip}
  	}
  ```

  Keep `trusted_proxies_strict`: without it a visitor can choose their own address. Then `docker compose up -d --force-recreate caddy`.

- **Docker Desktop** (Windows, macOS): visitors may all appear as one internal address, so they share one rate limit.

## Local backends

Targets need `https`. With `ALLOW_HTTP_TARGETS=true`, plain `http://` is also accepted for local hosts only: `localhost` or `*.localhost`, a name without a dot (a Docker service), `*.local`, `*.internal`, or a private or loopback IP address. Link-local and cloud metadata addresses are always refused.

- A service on the Docker host: `http://host.docker.internal:3000`. It must listen on an address containers can reach.
- `localhost` means the Edgeroute container itself, not your machine.
- A backend in another Compose project joins the `edge` network; the target is then `http://api:3000`:

  ```yaml
  services:
    api:
      networks: [default, edge]
  networks:
    edge:
      external: true
      name: edgeroute_edge
  ```

Attach only containers you trust to `edge`: they can call Edgeroute directly, skipping Caddy, and claim any client IP.

## Metrics

Edgeroute can send OpenTelemetry (OTLP/HTTP) metrics to any receiver. Settings and the metric are described in [METRICS](METRICS.md#self-hosted-docker-opentelemetry).

## Monitoring

Optional: Grafana, Loki (logs, kept 7 days), Prometheus (metrics, kept 15 days) and Alloy, which collects them. In `.env`:

```bash
GRAFANA_PASSWORD=change-me
OTEL_EXPORTER_OTLP_ENDPOINT=http://alloy:4318   # Edgeroute's own metrics
```

```bash
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up -d
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml down      # stop everything, including monitoring
```

To leave out the `-f` options every time, set `COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml` in `.env` (on Windows, separate with `;`).

- **Alloy mounts the Docker socket** to read the logs. That is full control of Docker, which means root on the server (`:ro` does not limit it). Do not run monitoring if that is not acceptable.
- Grafana is on `http://127.0.0.1:3000`, user `admin`. From another machine, use a tunnel: `ssh -L 3000:127.0.0.1:3000 you@server`. The password is applied only when Grafana first starts; change it in Grafana afterwards. While it is empty, Grafana keeps restarting.
- There are no ready-made dashboards yet. In Explore, try `{service="edgeroute"}` (Loki), and `edgeroute_request_duration_seconds_count` or `caddy_http_requests_total` (Prometheus).

## CaddyUI

Optional: manage Caddy in a browser with [CaddyUI](https://github.com/X4Applegate/caddyui), a third-party project that then controls your proxy.

```bash
docker compose -f docker-compose.yml -f docker-compose.caddyui.yml up -d --build
```

1. Open `http://127.0.0.1:8081` and create the administrator account straight away.
2. Add a proxy host: your domain (or `localhost`), forwarding with `http` to `edgeroute` port `8787`. For local plain HTTP, switch SSL and forced HTTPS off.

Until step 2 nothing is served on ports 80 and 443. CaddyUI cannot reach Edgeroute itself, so its upstream status shows it as unreachable; Caddy can, and proxies normally.

Use both `-f` options in every later command, or set `COMPOSE_FILE=docker-compose.yml:docker-compose.caddyui.yml` in `.env` (on Windows, separate with `;`).

- `docker/Caddyfile`, `SITE_ADDRESS` and `TLS_DIRECTIVE` are not used: set sites and certificates in CaddyUI. Your files are at `/certs`, and CaddyUI (user id 10001) must be able to read them. Caddy is the official image, so CaddyUI features that need extra Caddy modules do not work.
- Caddy's control port has no login. It listens only on the `control` network, shared by Caddy, CaddyUI and Alloy. Add nothing else to that network.
- With the default options a visitor's own `X-Forwarded-For` is ignored. Check this again if you change header or trusted-proxy options.
- With [monitoring](#monitoring) too, add its `-f` option and set `CADDY_METRICS_ADDRESS=caddy-control:2019` in `.env`, or Caddy's metrics are missing. Switch request metrics on in CaddyUI.
- Back to the Caddyfile: take `docker-compose.caddyui.yml` out of `COMPOSE_FILE` if you set it, remove `CADDY_METRICS_ADDRESS`, then `docker compose up -d --remove-orphans`.

## Differences from Cloudflare

- No caching: `cacheTtl` is accepted, but nothing is cached.
- One container. The config and the one-time token records are files on its volume, so do not run replicas.
- No Analytics Engine; use [OpenTelemetry metrics](#metrics).
- Health checks run every 60 seconds inside the container.
- No Cloudflare network in front: no DDoS protection, WAF or Access.

## Backup and restore

The `edgeroute_data` volume holds the config, its history and the one-time token records. Keep `.env` and `certs/` too.

```bash
mkdir -p ~/edgeroute-backup
docker compose stop edgeroute
docker run --rm -v edgeroute_edgeroute_data:/data:ro -v ~/edgeroute-backup:/backup debian:bookworm-slim \
  tar czf /backup/data.tar.gz -C /data .
docker compose start edgeroute
```

Restore, replacing what is there:

```bash
docker compose stop edgeroute
docker run --rm -v edgeroute_edgeroute_data:/data -v ~/edgeroute-backup:/backup:ro debian:bookworm-slim \
  sh -c 'find /data -mindepth 1 -delete && tar xzf /backup/data.tar.gz -C /data'
docker compose start edgeroute
```

`docker compose down -v` deletes the volumes, including the config.

## Upgrade

```bash
git pull
docker compose up -d --build
```

With monitoring or CaddyUI, add the same `-f` options (or set `COMPOSE_FILE` in `.env`). Image versions are pinned in the Compose files.
