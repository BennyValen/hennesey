/* global __ENV */
// k6: lease operations with N active leases, open loop (constant arrival rate).
//
//   k6 run -e BASE=http://127.0.0.1:8787 -e KEY=hk_... -e ACTIVE=1000 -e OUT=result.json bench/perf/k6/leases.js
//
// Background load: every active lease heartbeats at the SDK's default rhythm (every HB_S seconds,
// default 10), i.e. ACTIVE / HB_S heartbeats per second. Measured on top of that, at MEASURE_RATE per
// second each: acquire (a new sandbox), heartbeat (an existing lease), release, and claim (taking over
// an expired lease). The first WARMUP seconds are not measured. Latency = k6's http_req_duration
// (request sent to response received); because the executor is open loop, a slow server cannot
// lower the request rate.
import http from 'k6/http';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const BASE = __ENV.BASE;
const KEY = __ENV.KEY;
const ACTIVE = Number(__ENV.ACTIVE || 100);
const HB_S = Number(__ENV.HB_S || 10);
const WARMUP = Number(__ENV.WARMUP || 30);
const DURATION = Number(__ENV.DURATION || 180);
const MEASURE_RATE = Number(__ENV.MEASURE_RATE || 20);
const RUN = __ENV.RUN_TAG || `k6-${Date.now()}`;

const lat = {
  acquire: new Trend('lat_acquire', true),
  heartbeat: new Trend('lat_heartbeat', true),
  release: new Trend('lat_release', true),
  claim: new Trend('lat_claim', true),
  background: new Trend('lat_background_heartbeat', true),
};
const okCount = new Counter('ops_ok');
const errCount = new Counter('ops_error');
const unexpected = new Counter('ops_unexpected_status');

const headers = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const total = WARMUP + DURATION;
const vus = (rate) => ({ preAllocatedVUs: Math.max(10, Math.ceil(rate * 0.2)), maxVUs: Math.max(50, Math.ceil(rate * 2)) });
const bgRate = Math.max(1, Math.round(ACTIVE / HB_S));

export const options = {
  setupTimeout: '20m',
  discardResponseBodies: false,
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max', 'count'],
  scenarios: {
    background: { executor: 'constant-arrival-rate', rate: bgRate, timeUnit: '1s', duration: `${total}s`, exec: 'background', ...vus(bgRate) },
    acquire_release: { executor: 'constant-arrival-rate', rate: MEASURE_RATE, timeUnit: '1s', duration: `${total}s`, exec: 'acquireRelease', ...vus(MEASURE_RATE * 2) },
    heartbeat: { executor: 'constant-arrival-rate', rate: MEASURE_RATE, timeUnit: '1s', duration: `${total}s`, exec: 'heartbeat', ...vus(MEASURE_RATE) },
    claim: { executor: 'constant-arrival-rate', rate: Math.max(1, Math.round(MEASURE_RATE / 4)), timeUnit: '1s', duration: `${total}s`, exec: 'claim', ...vus(MEASURE_RATE) },
  },
};

const measuring = () => (Date.now() - exec.scenario.startTime) / 1000 >= WARMUP;
function record(trend, res, want) {
  const good = want.includes(res.status);
  if (!measuring()) return good;
  if (good) {
    trend.add(res.timings.duration);
    okCount.add(1);
  } else if (res.status === 0 || res.status >= 500) errCount.add(1, { status: String(res.status) });
  else unexpected.add(1, { status: String(res.status) });
  return good;
}

function acquireBody(sandbox, worker, ttl) {
  return JSON.stringify({ sandbox_id: sandbox, provider: 'mock', worker_id: worker, agent_run_id: `${sandbox}-run`, ttl_ms: ttl, heartbeat_interval_ms: HB_S * 1000 });
}

export function setup() {
  const leases = [];
  const batch = 200;
  for (let i = 0; i < ACTIVE; i += batch) {
    const reqs = [];
    for (let j = i; j < Math.min(ACTIVE, i + batch); j++) reqs.push(['POST', `${BASE}/v1/leases`, acquireBody(`${RUN}-a-${j}`, `w-${j}`, HB_S * 2000), { headers }]);
    for (const r of http.batch(reqs)) {
      if (r.status !== 201) throw new Error(`setup acquire failed: ${r.status} ${r.body}`);
      const l = r.json('lease');
      leases.push({ id: l.lease_id, worker: l.owner.worker_id, version: l.owner_since_version });
    }
  }
  // A pool of short leases left to expire, for the claim measurement.
  const expiring = [];
  const n = Math.max(50, Math.round((MEASURE_RATE / 4) * total * 1.2));
  for (let i = 0; i < n; i += batch) {
    const reqs = [];
    for (let j = i; j < Math.min(n, i + batch); j++) reqs.push(['POST', `${BASE}/v1/leases`, acquireBody(`${RUN}-x-${j}`, `dead-${j}`, 100), { headers }]);
    for (const r of http.batch(reqs)) if (r.status === 201) expiring.push(r.json('lease').lease_id);
  }
  return { leases, expiring };
}

export function background(data) {
  const l = data.leases[exec.scenario.iterationInTest % data.leases.length];
  const res = http.post(`${BASE}/v1/leases/${l.id}/heartbeat`, JSON.stringify({ worker_id: l.worker, version: l.version }), { headers, tags: { op: 'background' } });
  record(lat.background, res, [200]);
}

export function heartbeat(data) {
  const l = data.leases[(exec.scenario.iterationInTest * 7919) % data.leases.length];
  const res = http.post(`${BASE}/v1/leases/${l.id}/heartbeat`, JSON.stringify({ worker_id: l.worker, version: l.version }), { headers, tags: { op: 'heartbeat' } });
  record(lat.heartbeat, res, [200]);
}

export function acquireRelease() {
  const i = exec.scenario.iterationInTest;
  const sandbox = `${RUN}-ar-${exec.vu.idInTest}-${i}`;
  const a = http.post(`${BASE}/v1/leases`, acquireBody(sandbox, `ar-${i}`, 20000), { headers, tags: { op: 'acquire' } });
  if (!record(lat.acquire, a, [201])) return;
  const l = a.json('lease');
  const r = http.post(`${BASE}/v1/leases/${l.lease_id}/release`, JSON.stringify({ worker_id: l.owner.worker_id, version: l.version }), { headers, tags: { op: 'release' } });
  record(lat.release, r, [200]);
}

export function claim(data) {
  const i = exec.scenario.iterationInTest;
  if (i >= data.expiring.length) return;
  const res = http.post(`${BASE}/v1/leases/claim`, JSON.stringify({ worker_id: `claimer-${i}`, lease_id: data.expiring[i] }), { headers, tags: { op: 'claim' } });
  record(lat.claim, res, [200]);
}

export function handleSummary(data) {
  const pick = (name) => {
    const m = data.metrics[name];
    if (!m) return null;
    const v = m.values;
    return { count: v.count, min: v.min, p50: v.med, p95: v['p(95)'], p99: v['p(99)'], max: v.max };
  };
  const ok = data.metrics.ops_ok ? data.metrics.ops_ok.values.count : 0;
  const err = data.metrics.ops_error ? data.metrics.ops_error.values.count : 0;
  const bad = data.metrics.ops_unexpected_status ? data.metrics.ops_unexpected_status.values.count : 0;
  const out = {
    suite: 'leases',
    active_leases: ACTIVE,
    background_heartbeats_per_s: bgRate,
    measure_rate_per_s: MEASURE_RATE,
    warmup_s: WARMUP,
    duration_s: DURATION,
    latency_ms: { acquire: pick('lat_acquire'), heartbeat: pick('lat_heartbeat'), release: pick('lat_release'), claim: pick('lat_claim'), background_heartbeat: pick('lat_background_heartbeat') },
    ops_ok: ok,
    ops_error: err,
    ops_unexpected_status: bad,
    error_rate: ok + err + bad ? (err + bad) / (ok + err + bad) : 0,
    dropped_iterations: data.metrics.dropped_iterations ? data.metrics.dropped_iterations.values.count : 0,
  };
  const res = { stdout: `${JSON.stringify(out, null, 2)}\n` };
  if (__ENV.OUT) res[__ENV.OUT] = JSON.stringify(out, null, 2);
  return res;
}
