# workerd configuration of the Docker build. The Cloudflare equivalent is wrangler.toml.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .main),
    (name = "kv", disk = (path = "/data/kv", writable = true)),
    (name = "do", disk = (path = "/data/do", writable = true)),
    # Outbound requests: public and private addresses, never link-local or cloud metadata.
    (name = "internet", network = (
      allow = ["public", "private"],
      deny = ["169.254.0.0/16", "fe80::/10", "fd00:ec2::/32", "fd20:ce::/32", "100.100.100.200/32"],
      tlsOptions = (trustBrowserCas = true),
    )),
  ],
  sockets = [
    (name = "http", address = "*:8787", http = (), service = "main"),
    # Health checks, called by start.sh. Loopback only.
    (name = "cron", address = "127.0.0.1:8788", http = (), service = (name = "main", entrypoint = "cron")),
  ]
);

const main :Workerd.Worker = (
  modules = [(name = "entry.js", esModule = embed "entry.js")],
  compatibilityDate = "2026-11-01",
  bindings = [
    (name = "PROXY_CONFIG", kvNamespace = "kv"),
    (name = "REPLAY", durableObjectNamespace = "ReplayGuard"),
    (name = "SELF_HOSTED", text = "true"),
    # Settings. Each one is optional; docker/entry.ts treats an empty value as unset.
    (name = "ADMIN_KEY", fromEnvironment = "ADMIN_KEY"),
    (name = "AUTH_SALT", fromEnvironment = "AUTH_SALT"),
    (name = "AUTH_KEYS", fromEnvironment = "AUTH_KEYS"),
    (name = "TURNSTILE_SECRET_KEY", fromEnvironment = "TURNSTILE_SECRET_KEY"),
    (name = "BACKEND_SECRET", fromEnvironment = "BACKEND_SECRET"),
    (name = "BACKEND_SECRET_HEADER", fromEnvironment = "BACKEND_SECRET_HEADER"),
    (name = "ALLOW_HTTP_TARGETS", fromEnvironment = "ALLOW_HTTP_TARGETS"),
    (name = "REQUEST_TIMEOUT", fromEnvironment = "REQUEST_TIMEOUT"),
    (name = "CACHE_TTL", fromEnvironment = "CACHE_TTL"),
    (name = "LOG_SUCCESS_SAMPLE", fromEnvironment = "LOG_SUCCESS_SAMPLE"),
    (name = "OTEL_EXPORTER_OTLP_ENDPOINT", fromEnvironment = "OTEL_EXPORTER_OTLP_ENDPOINT"),
    (name = "OTEL_EXPORTER_OTLP_HEADERS", fromEnvironment = "OTEL_EXPORTER_OTLP_HEADERS"),
  ],
  durableObjectNamespaces = [(className = "ReplayGuard", uniqueKey = "edgeroute-replay", enableSql = true)],
  durableObjectStorage = (localDisk = "do"),
  globalOutbound = "internet",
);
