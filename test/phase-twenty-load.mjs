import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

function integer(name, min, max) {
  const value = Number(process.env[name]);
  assert.ok(Number.isSafeInteger(value) && value >= min && value <= max,
    `Set ${name} to an integer from ${min} through ${max}.`);
  return value;
}

assert.ok(process.env.FARM_API_ORIGIN, 'Set FARM_API_ORIGIN to the staging origin.');
const origin = new URL(process.env.FARM_API_ORIGIN);
const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
assert.ok(origin.origin === process.env.FARM_API_ORIGIN && (origin.protocol === 'https:' || local && origin.protocol === 'http:'),
  'Use an HTTPS staging origin or a loopback HTTP origin.');
assert.ok(local || process.env.FARMLAND_STAGING_ORIGIN === origin.origin,
  'Set FARMLAND_STAGING_ORIGIN to the same origin to confirm the staging target.');

const tokens = (process.env.FARMLAND_LOAD_ID_TOKENS ?? '').split(',').map((token) => token.trim()).filter(Boolean);
assert.ok(tokens.length > 0, 'Set FARMLAND_LOAD_ID_TOKENS to comma-separated tokens for disposable staging accounts.');
const target = 10 * integer('FARMLAND_EXPECTED_PEAK_RPS', 1, 1_000);
const seconds = integer('FARMLAND_LOAD_SECONDS', 1, 300);
const concurrency = integer('FARMLAND_LOAD_CONCURRENCY', 1, 500);
const p95Limit = integer('FARMLAND_LOAD_P95_MS', 1, 15_000);
const endpoints = ['/v1/farm', '/v1/farm', '/v1/world', '/v1/world/parcels', '/v1/leaderboard/empires/empire'];
const stats = new Map([...new Set(endpoints)].map((path) => [path, { samples: [], failures: 0 }]));
const start = performance.now();
const deadline = start + seconds * 1_000;
let nextSlot = 0;
let issued = 0;

async function worker() {
  while (nextSlot < target * seconds) {
    const slot = nextSlot++;
    const delay = start + slot * 1_000 / target - performance.now();
    if (delay > 0) await sleep(delay);
    if (performance.now() >= deadline) return;

    const path = endpoints[slot % endpoints.length];
    const metric = stats.get(path);
    const sentAt = performance.now();
    issued++;
    try {
      const response = await fetch(origin.origin + path, {
        headers: { authorization: `Bearer ${tokens[slot % tokens.length]}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      await response.arrayBuffer();
      if (response.status !== 200) metric.failures++;
    } catch {
      metric.failures++;
    } finally {
      metric.samples.push(performance.now() - sentAt);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

let passed = issued >= Math.ceil(target * seconds * 0.99);
const results = {};
for (const [path, metric] of stats) {
  metric.samples.sort((a, b) => a - b);
  const p95 = metric.samples[Math.ceil(metric.samples.length * 0.95) - 1] ?? null;
  results[path] = { requests: metric.samples.length, failures: metric.failures, p95Ms: p95 === null ? null : Math.round(p95) };
  passed &&= metric.failures === 0 && p95 !== null && p95 <= p95Limit;
}
console.log(JSON.stringify({ targetRps: target, achievedRps: issued / seconds, seconds, concurrency,
  p95LimitMs: p95Limit, passed, endpoints: results }, null, 2));
if (!passed) process.exitCode = 1;
