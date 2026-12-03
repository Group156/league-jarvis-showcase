/** In-process metrics with bounded names/labels; export transport is a later boundary. */
export type MetricKind = 'counter' | 'gauge' | 'histogram';
export type MetricValue = { name: string; kind: MetricKind; labels: Record<string, string>; value: number; count?: number; sum?: number; buckets?: Record<string, number> };
export type MetricDefinition = { kind: MetricKind; buckets?: number[] };

const NAME = /^[a-z][a-z0-9_]{1,63}$/u;
const LABEL = /^[a-z][a-z0-9_]{0,31}$/u;
const VALUE = /^[A-Za-z0-9_.-]{1,32}$/u;
const FORBIDDEN_LABELS = new Set(['email', 'name', 'summoner', 'account', 'token', 'ip', 'text']);

function validName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !NAME.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}
function labels(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid metric labels');
  const result: Record<string, string> = {};
  const entries = Object.entries(value);
  if (entries.length > 8) throw new Error('Too many metric labels');
  for (const [key, raw] of entries) {
    if (!LABEL.test(key) || FORBIDDEN_LABELS.has(key) || typeof raw !== 'string' || !VALUE.test(raw)) throw new Error('Invalid metric label');
    result[key] = raw;
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}
function key(name: string, values: Record<string, string>) { return `${name}|${JSON.stringify(values)}`; }

export const DEFAULT_METRICS: Readonly<Record<string, MetricDefinition>> = Object.freeze({
  state_reconstruction_total: { kind: 'counter' },
  state_reconstruction_errors_total: { kind: 'counter' },
  observation_gap_total: { kind: 'counter' },
  intervention_decision_total: { kind: 'counter' },
  client_errors_total: { kind: 'counter' },
  client_latency_ms: { kind: 'histogram', buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500] },
  telemetry_queue_depth: { kind: 'gauge' },
});

export class Metrics {
  #definitions: Map<string, MetricDefinition>;
  #values = new Map<string, { name: string; kind: MetricKind; labels: Record<string, string>; value: number; count: number; sum: number; buckets: Record<string, number> }>();
  #maxSeries: number;
  constructor(definitions: Record<string, MetricDefinition> = DEFAULT_METRICS, maxSeries = 256) {
    if (!Number.isSafeInteger(maxSeries) || maxSeries < 1) throw new Error('Invalid metric series budget');
    this.#definitions = new Map(Object.entries(definitions).map(([name, definition]) => {
      validName(name, 'metric name');
      if (!['counter', 'gauge', 'histogram'].includes(definition.kind)) throw new Error('Invalid metric kind');
      if (definition.kind === 'histogram') {
        if (!definition.buckets?.length || definition.buckets.length > 32 || definition.buckets.some((bucket, index) => !Number.isFinite(bucket) || bucket <= 0 || (index > 0 && bucket <= definition.buckets![index - 1]))) throw new Error('Invalid histogram buckets');
      }
      return [name, { kind: definition.kind, buckets: definition.buckets ? [...definition.buckets] : undefined }];
    }));
    this.#maxSeries = maxSeries;
  }
  record(name: string, value: number, metricLabels: Record<string, string> = {}) {
    validName(name, 'metric name');
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid metric value');
    const definition = this.#definitions.get(name);
    if (!definition) throw new Error('Metric is not registered');
    const normalized = labels(metricLabels);
    const series = key(name, normalized);
    let current = this.#values.get(series);
    if (!current) {
      if (this.#values.size >= this.#maxSeries) throw new Error('Metric series budget exhausted');
      const buckets: Record<string, number> = {};
      if (definition.kind === 'histogram') for (const bucket of definition.buckets!) buckets[String(bucket)] = 0;
      current = { name, kind: definition.kind, labels: normalized, value: 0, count: 0, sum: 0, buckets };
      this.#values.set(series, current);
    }
    if (definition.kind === 'counter') current.value += value;
    else if (definition.kind === 'gauge') current.value = value;
    else { current.count += 1; current.sum += value; for (const bucket of definition.buckets!) if (value <= bucket) current.buckets[String(bucket)] += 1; }
  }
  snapshot(): MetricValue[] {
    return [...this.#values.values()].sort((a, b) => key(a.name, a.labels).localeCompare(key(b.name, b.labels))).map(value => value.kind === 'histogram'
      ? { name: value.name, kind: value.kind, labels: { ...value.labels }, value: value.count ? value.sum / value.count : 0, count: value.count, sum: value.sum, buckets: { ...value.buckets } }
      : { name: value.name, kind: value.kind, labels: { ...value.labels }, value: value.value });
  }
  reset() { this.#values.clear(); }
}
