/** Entry point of the Docker build (see docker/config.capnp). Cloudflare uses src/index.ts directly. */
import type { Env } from '../src/config';
import { runHealthChecks } from '../src/health';
import worker from '../src/index';
import { cleanEnv, fromProxy } from './from-proxy';

export { ReplayGuard } from '../src/index';

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => worker.fetch(fromProxy(request), cleanEnv(env), ctx)
};

/** Stands in for the Cron Trigger. Served on a loopback-only socket and called by docker/start.sh. */
export const cron = {
  fetch: async (_request: Request, env: Env) => Response.json({ down: await runHealthChecks(cleanEnv(env)) })
};
