/* global __ENV */
// k6: one hot sandbox, many contenders. One holder heartbeats; CONTENDERS workers each try to acquire
// the same sandbox about once a second (open loop, CONTENDERS attempts per second in total). Every
// attempt must be refused with LeaseConflict (409) while the holder is alive; a 201 for anyone else is
// a correctness failure and is counted.
//
//   k6 run -e BASE=... -e KEY=... -e CONTENDERS=1000 -e OUT=hot.json bench/perf/k6/hot.js
import http from 'k6/http';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const BASE = __ENV.BASE;
const KEY = __ENV.KEY;
const CONTENDERS = Number(__ENV.CONTENDERS || 1000);
const WARMUP = Number(__ENV.WARMUP || 30);
const DURATION = Number(__ENV.DURATION || 180);
const headers = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
// The sandbox name is chosen once, in setup(), and handed to every VU: k6 runs this file's top level once
// per VU, so a name computed here (e.g. from Date.now()) differs between VUs. The first run did exactly
// that and counted each VU's win on its own sandbox as a "wrong winner" (about 140 per run).

const conflictLat = new Trend('lat_conflict', true);
const holderLat = new Trend('lat_holder_heartbeat', true);
const wrongWinner = new Counter('wrong_winner');
const errors = new Counter('ops_error');
const ok = new Counter('ops_ok');

export const options = {
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max', 'count'],
  scenarios: {
    holder: { executor: 'constant-arrival-rate', rate: 2, timeUnit: '1s', duration: `${WARMUP + DURATION}s`, exec: 'holder', preAllocatedVUs: 2, maxVUs: 10 },
    contenders: { executor: 'constant-arrival-rate', rate: CONTENDERS, timeUnit: '1s', duration: `${WARMUP + DURATION}s`, exec: 'contend', preAllocatedVUs: Math.ceil(CONTENDERS / 5), maxVUs: CONTENDERS * 2 },
  },
};

const measuring = () => (Date.now() - exec.scenario.startTime) / 1000 >= WARMUP;

export function setup() {
  const sandbox = `hot-${__ENV.RUN_TAG || Date.now()}`;
  const r = http.post(`${BASE}/v1/leases`, JSON.stringify({ sandbox_id: sandbox, provider: 'mock', worker_id: 'holder', agent_run_id: `${sandbox}-run`, ttl_ms: 20000, heartbeat_interval_ms: 500 }), { headers });
  if (r.status !== 201) throw new Error(`holder acquire failed: ${r.status} ${r.body}`);
  const l = r.json('lease');
  return { id: l.lease_id, version: l.owner_since_version, sandbox };
}

export function holder(data) {
  const r = http.post(`${BASE}/v1/leases/${data.id}/heartbeat`, JSON.stringify({ worker_id: 'holder', version: data.version }), { headers });
  if (!measuring()) return;
  if (r.status === 200) holderLat.add(r.timings.duration);
  else errors.add(1);
}

export function contend(data) {
  const i = exec.scenario.iterationInTest;
  const r = http.post(`${BASE}/v1/leases`, JSON.stringify({ sandbox_id: data.sandbox, provider: 'mock', worker_id: `c-${i % CONTENDERS}`, agent_run_id: `${data.sandbox}-run-${i}`, ttl_ms: 20000 }), { headers });
  if (r.status === 201) wrongWinner.add(1); // counted during warm-up too: correctness is not sampled
  if (!measuring()) return;
  if (r.status === 409) {
    conflictLat.add(r.timings.duration);
    ok.add(1);
  } else if (r.status !== 201) errors.add(1);
}

export function handleSummary(data) {
  const pick = (name) => {
    const m = data.metrics[name];
    if (!m) return null;
    const v = m.values;
    return { count: v.count, min: v.min, p50: v.med, p95: v['p(95)'], p99: v['p(99)'], max: v.max };
  };
  const n = (name) => (data.metrics[name] ? data.metrics[name].values.count : 0);
  const out = {
    suite: 'hot',
    contenders_per_s: CONTENDERS,
    warmup_s: WARMUP,
    duration_s: DURATION,
    latency_ms: { conflict: pick('lat_conflict'), holder_heartbeat: pick('lat_holder_heartbeat') },
    refused_ok: n('ops_ok'),
    wrong_winners: n('wrong_winner'),
    ops_error: n('ops_error'),
    error_rate: n('ops_ok') + n('ops_error') ? n('ops_error') / (n('ops_ok') + n('ops_error')) : 0,
    dropped_iterations: n('dropped_iterations'),
  };
  const res = { stdout: `${JSON.stringify(out, null, 2)}\n` };
  if (__ENV.OUT) res[__ENV.OUT] = JSON.stringify(out, null, 2);
  return res;
}
