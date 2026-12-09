# Build context: the repository root (see docker-compose.yml).

# Bundle the Worker and take the workerd binary of the version in the lockfile (amd64 or arm64).
FROM node:24-bookworm-slim AS build
WORKDIR /src
ENV CI=true WRANGLER_SEND_METRICS=false
RUN npm install -g pnpm@11.9.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json wrangler.toml ./
COPY src src
COPY docker docker
RUN pnpm exec wrangler deploy docker/entry.ts --dry-run --outdir /out \
  && cp node_modules/.pnpm/@cloudflare+workerd-linux-*/node_modules/@cloudflare/workerd-linux-*/bin/workerd /out/workerd

FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --no-create-home edgeroute \
  && mkdir -p /data/kv /data/do \
  && chown -R edgeroute /data
WORKDIR /app
COPY --from=build /out/workerd /out/entry.js ./
COPY docker/config.capnp docker/start.sh ./
USER edgeroute
EXPOSE 8787
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s \
  CMD curl -fsS -o /dev/null http://127.0.0.1:8787/health || exit 1
CMD ["sh", "/app/start.sh"]
