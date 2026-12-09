#!/bin/sh
# Health checks stand in for the Cloudflare Cron Trigger: call them every 60 seconds.
(
  while true; do
    sleep 60
    curl -fsS -o /dev/null --max-time 50 http://127.0.0.1:8788/ ||
      echo '{"level":"error","error":"health check call failed"}'
  done
) &
exec /app/workerd serve /app/config.capnp --verbose
