import { describe, it, expect } from 'vitest';
import { createMetrics } from '../src/metrics.js';

describe('createMetrics', () => {
  it('counts and renders a counter in Prometheus text', () => {
    const m = createMetrics();
    const c = m.counter('events_total', 'events processed');
    c.inc();
    c.inc(2);
    const out = m.renderProm();
    expect(out).toContain('# HELP events_total events processed');
    expect(out).toContain('# TYPE events_total counter');
    expect(out).toContain('events_total 3');
  });

  it('keeps separate series per label set', () => {
    const m = createMetrics();
    const c = m.counter('calls_total', 'downstream calls');
    c.inc(1, { downstream: 'slack', outcome: 'ok' });
    c.inc(1, { downstream: 'slack', outcome: 'ok' });
    c.inc(1, { downstream: 'github', outcome: 'error' });
    const out = m.renderProm();
    expect(out).toContain('calls_total{downstream="slack",outcome="ok"} 2');
    expect(out).toContain('calls_total{downstream="github",outcome="error"} 1');
  });

  it('is stable regardless of label insertion order', () => {
    const m = createMetrics();
    const c = m.counter('x_total', 'x');
    c.inc(1, { b: '2', a: '1' });
    c.inc(1, { a: '1', b: '2' });
    const out = m.renderProm();
    expect(out).toContain('x_total{a="1",b="2"} 2');
  });

  it('records histogram buckets cumulatively with _sum and _count', () => {
    const m = createMetrics();
    const h = m.histogram('latency_ms', 'latency', [10, 100, 1000]);
    h.observe(5);
    h.observe(50);
    h.observe(5000);
    const out = m.renderProm();
    expect(out).toContain('# TYPE latency_ms histogram');
    expect(out).toContain('latency_ms_bucket{le="10"} 1'); // only the 5ms obs
    expect(out).toContain('latency_ms_bucket{le="100"} 2'); // 5 + 50
    expect(out).toContain('latency_ms_bucket{le="1000"} 2'); // 5000 excluded
    expect(out).toContain('latency_ms_bucket{le="+Inf"} 3');
    expect(out).toContain('latency_ms_sum 5055');
    expect(out).toContain('latency_ms_count 3');
  });

  it('escapes label values', () => {
    const m = createMetrics();
    m.counter('q_total', 'q').inc(1, { path: 'a"b\\c' });
    expect(m.renderProm()).toContain('q_total{path="a\\"b\\\\c"} 1');
  });
});
