import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { replay } from '../packages/core/src/replay.ts';

const iterations = Number(process.env.LJ_BENCH_ITERATIONS ?? 500);
if (!Number.isSafeInteger(iterations) || iterations < 10 || iterations > 10000) throw new Error('LJ_BENCH_ITERATIONS must be 10..10000');
const fixture = JSON.parse(await readFile(new URL('../fixtures/synthetic-session.json', import.meta.url), 'utf8'));
for (let i = 0; i < 10; i += 1) replay(fixture);
const durations = [];
const startHeap = process.memoryUsage().heapUsed;
for (let i = 0; i < iterations; i += 1) {
  const started = performance.now();
  const result = replay(fixture);
  durations.push(performance.now() - started);
  if (result.frames !== 4 || result.mode !== 'shadow' || result.interventions !== 0) throw new Error('Benchmark fixture invariant failed');
}
durations.sort((a, b) => a - b);
const percentile = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))];
console.log(JSON.stringify({ iterations, framesPerRun: fixture.frames.length, milliseconds: { p50: percentile(0.5), p95: percentile(0.95), max: durations.at(-1) }, heapDeltaBytes: process.memoryUsage().heapUsed - startHeap }, null, 2));
