/**
 * Minimal in-process metrics registry (phase 7, operate — ARCHITECTURE §8 SLIs). Dependency-free:
 * counters and histograms with a Prometheus text exposition at `/metrics`. A hosted scrape target,
 * dashboards and paging are deployment concerns (ADR 0001) — this gives services a local, testable
 * metrics surface without adding a client library.
 *
 * Labels are a flat string→string map; a series is identified by name + sorted labels. Histogram
 * buckets are cumulative (`le`), plus `_sum` and `_count`, matching Prometheus conventions.
 */
export type Labels = Record<string, string>;

export interface Counter {
  inc(by?: number, labels?: Labels): void;
}

export interface Histogram {
  observe(value: number, labels?: Labels): void;
}

export interface Metrics {
  counter(name: string, help: string): Counter;
  histogram(name: string, help: string, buckets: number[]): Histogram;
  /** Prometheus text exposition of every registered series. */
  renderProm(): string;
}

interface CounterState {
  kind: 'counter';
  help: string;
  series: Map<string, { labels: Labels; value: number }>;
}

interface HistogramState {
  kind: 'histogram';
  help: string;
  buckets: number[];
  series: Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>;
}

function seriesKey(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  return keys.map((k) => `${k}=${labels[k] ?? ''}`).join(',');
}

function renderLabels(labels: Labels, extra?: Labels): string {
  const merged = { ...labels, ...(extra ?? {}) };
  const keys = Object.keys(merged).sort();
  if (keys.length === 0) return '';
  const body = keys
    .map((k) => `${k}="${String(merged[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
    .join(',');
  return `{${body}}`;
}

export function createMetrics(): Metrics {
  const metrics = new Map<string, CounterState | HistogramState>();

  const counter = (name: string, help: string): Counter => {
    let state = metrics.get(name) as CounterState | undefined;
    if (!state) {
      state = { kind: 'counter', help, series: new Map() };
      metrics.set(name, state);
    }
    return {
      inc: (by = 1, labels = {}) => {
        const key = seriesKey(labels);
        const existing = state.series.get(key);
        if (existing) existing.value += by;
        else state.series.set(key, { labels, value: by });
      },
    };
  };

  const histogram = (name: string, help: string, buckets: number[]): Histogram => {
    let state = metrics.get(name) as HistogramState | undefined;
    if (!state) {
      const sorted = [...buckets].sort((a, b) => a - b);
      state = { kind: 'histogram', help, buckets: sorted, series: new Map() };
      metrics.set(name, state);
    }
    const self = state;
    return {
      observe: (value, labels = {}) => {
        const key = seriesKey(labels);
        let s = self.series.get(key);
        if (!s) {
          s = { labels, counts: new Array(self.buckets.length).fill(0), sum: 0, count: 0 };
          self.series.set(key, s);
        }
        s.sum += value;
        s.count += 1;
        for (let i = 0; i < self.buckets.length; i++) {
          if (value <= (self.buckets[i] as number)) s.counts[i] = (s.counts[i] as number) + 1;
        }
      },
    };
  };

  const renderProm = (): string => {
    const lines: string[] = [];
    for (const [name, state] of metrics) {
      lines.push(`# HELP ${name} ${state.help}`);
      lines.push(`# TYPE ${name} ${state.kind}`);
      if (state.kind === 'counter') {
        for (const s of state.series.values()) {
          lines.push(`${name}${renderLabels(s.labels)} ${s.value}`);
        }
      } else {
        for (const s of state.series.values()) {
          for (let i = 0; i < state.buckets.length; i++) {
            lines.push(
              `${name}_bucket${renderLabels(s.labels, { le: String(state.buckets[i]) })} ${s.counts[i]}`,
            );
          }
          lines.push(`${name}_bucket${renderLabels(s.labels, { le: '+Inf' })} ${s.count}`);
          lines.push(`${name}_sum${renderLabels(s.labels)} ${s.sum}`);
          lines.push(`${name}_count${renderLabels(s.labels)} ${s.count}`);
        }
      }
    }
    return lines.join('\n') + '\n';
  };

  return { counter, histogram, renderProm };
}
