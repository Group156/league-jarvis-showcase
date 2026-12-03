import test from 'node:test';
import assert from 'node:assert/strict';
import { Metrics } from '../packages/observability/src/metrics.ts';

test('metrics retain bounded counters, gauges and histogram summaries', () => {
  const metrics = new Metrics();
  metrics.record('state_reconstruction_total', 1, { source: 'lcd' });
  metrics.record('state_reconstruction_total', 2, { source: 'lcd' });
  metrics.record('telemetry_queue_depth', 4);
  metrics.record('client_latency_ms', 10, { source: 'lcd' });
  metrics.record('client_latency_ms', 100, { source: 'lcd' });
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.find(item => item.name === 'state_reconstruction_total')?.value, 3);
  assert.deepEqual(snapshot.find(item => item.name === 'telemetry_queue_depth')?.value, 4);
  const histogram = snapshot.find(item => item.name === 'client_latency_ms');
  assert.equal(histogram?.count, 2);
  assert.equal(histogram?.buckets?.['50'], 1);
  assert.equal(histogram?.buckets?.['250'], 2);
});

test('metrics reject PII labels, unknown names, non-finite values and series explosion', () => {
  const metrics = new Metrics({ test_counter: { kind: 'counter' } }, 1);
  assert.throws(() => metrics.record('unknown_metric', 1), /not registered/);
  assert.throws(() => metrics.record('test_counter', 1, { email: 'person' }), /label/);
  assert.throws(() => metrics.record('test_counter', NaN), /value/);
  metrics.record('test_counter', 1, { source: 'one' });
  assert.throws(() => metrics.record('test_counter', 1, { source: 'two' }), /series budget/);
});
