/**
 * OpenTelemetry metrics of the Docker build, on when OTEL_EXPORTER_OTLP_ENDPOINT is set (docs/METRICS.md).
 * Stands in for the Analytics Engine binding, so src/ records both from the same data points (src/metrics.ts),
 * and pushes them as OTLP/HTTP JSON each time docker/start.sh calls the cron socket.
 * Hand-written for one cumulative histogram; use the OpenTelemetry SDK if traces or more instruments are needed.
 */
export interface OtelSettings {
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_HEADERS?: string;
}

/** Histogram bucket bounds in seconds; the longest covers the default request timeout. */
const BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } };
interface Series {
  attributes: Attribute[];
  count: number;
  sum: number;
  buckets: number[];
}

// Totals since this process started. Every label comes from a fixed set or from the routing config, never freely
// from a caller, so the number of series stays small.
const series = new Map<string, Series>();
let startedAt = 0; // set on first use: a Worker has no clock while it loads

export function resetMetrics(): void {
  series.clear();
  startedAt = 0;
}

const text = (key: string, stringValue: string): Attribute => ({ key, value: { stringValue } });
const nanos = (ms: number) => `${ms}000000`;

export const otelDataset: AnalyticsEngineDataset = {
  writeDataPoint(point) {
    const [route, method, outcome, target, keyId] = (point?.blobs ?? []) as string[];
    const [status = 0, ms = 0] = point?.doubles ?? [];
    const attributes: Attribute[] = [
      text('http.request.method', METHODS.has(method!) ? method! : '_OTHER'),
      { key: 'http.response.status_code', value: { intValue: String(status) } }
    ];
    if (route) attributes.push(text('edgeroute.route', route));
    if (outcome) attributes.push(text('edgeroute.outcome', outcome));
    if (target) attributes.push(text('edgeroute.backend', new URL(target).origin)); // the path is caller-controlled
    // Only a verified key id: on a failed signature it is whatever the caller sent.
    if (keyId && outcome === 'AUTH_SUCCESS') attributes.push(text('edgeroute.key_id', keyId));

    startedAt ||= Date.now();
    const id = JSON.stringify(attributes);
    let s = series.get(id);
    if (!s) {
      s = { attributes, count: 0, sum: 0, buckets: new Array<number>(BOUNDS.length + 1).fill(0) };
      series.set(id, s);
    }
    const seconds = ms / 1000;
    s.count++;
    s.sum += seconds;
    const bucket = BOUNDS.findIndex(bound => seconds <= bound);
    s.buckets[bucket === -1 ? BOUNDS.length : bucket]!++;
  }
};

/** "k1=v1,k2=v2" with URL-encoded values, as the OpenTelemetry specification defines it. */
function parseHeaders(value = ''): Array<[string, string]> {
  return value
    .split(',')
    .filter(pair => pair.includes('='))
    .map(pair => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at).trim(), decodeURIComponent(pair.slice(at + 1).trim())];
    });
}

function payload(now: number) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: [text('service.name', 'edgeroute')] },
        scopeMetrics: [
          {
            scope: { name: 'edgeroute' },
            metrics: [
              {
                name: 'edgeroute.request.duration',
                description: 'Time until the response headers, per finished request',
                unit: 's',
                histogram: {
                  aggregationTemporality: 2, // cumulative: a lost export loses nothing
                  dataPoints: [...series.values()].map(s => ({
                    attributes: s.attributes,
                    startTimeUnixNano: nanos(startedAt),
                    timeUnixNano: nanos(now),
                    count: String(s.count),
                    sum: s.sum,
                    bucketCounts: s.buckets.map(String),
                    explicitBounds: BOUNDS
                  }))
                }
              }
            ]
          }
        ]
      }
    ]
  };
}

const exportFailed = (reason: string) => console.error(JSON.stringify({ level: 'error', error: `OTLP metrics export failed: ${reason}` }));

/** Send the totals to the collector. Never throws: a collector problem must not stop the health checks. */
export async function exportMetrics(settings: OtelSettings): Promise<void> {
  const endpoint = settings.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint || !series.size) return;
  let request: Request;
  try {
    const headers = new Headers(parseHeaders(settings.OTEL_EXPORTER_OTLP_HEADERS));
    headers.set('Content-Type', 'application/json');
    request = new Request(`${endpoint.replace(/\/+$/, '')}/v1/metrics`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload(Date.now())),
      redirect: 'manual', // the headers may hold credentials
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    // Not the error's message: it repeats the setting, which may hold credentials.
    return exportFailed('check OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS');
  }
  try {
    const res = await fetch(request);
    void res.body?.cancel();
    if (!res.ok) exportFailed(`collector answered ${res.status}`);
  } catch (e) {
    exportFailed(e instanceof Error ? e.message : String(e));
  }
}
