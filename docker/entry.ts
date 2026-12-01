/** Entry point of the Docker build (see docker/config.capnp). Cloudflare uses src/index.ts directly. */
import type { Env } from '../src/config';
import { runHealthChecks } from '../src/health';
import worker from '../src/index';
import { cleanEnv, fromProxy } from './from-proxy';
import { exportMetrics, otelDataset, type OtelSettings } from './otel';

export { ReplayGuard } from '../src/index';

type DockerEnv = Env & OtelSettings;

/** The settings as the Worker expects them. Requests are recorded only when there is somewhere to send them. */
function settings(env: DockerEnv): DockerEnv {
  const out = cleanEnv(env);
  return out.OTEL_EXPORTER_OTLP_ENDPOINT ? { ...out, METRICS: otelDataset } : out;
}

export default {
  fetch: (request: Request, env: DockerEnv, ctx: ExecutionContext) => worker.fetch(fromProxy(request), settings(env), ctx)
};

/** Stands in for the Cron Trigger. Served on a loopback-only socket and called by docker/start.sh. */
export const cron = {
  fetch: async (_request: Request, env: DockerEnv) => {
    const current = settings(env);
    const [down] = await Promise.all([runHealthChecks(current), exportMetrics(current)]);
    return Response.json({ down });
  }
};
