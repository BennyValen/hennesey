/**
 * Baseline: a lease on a single Redis with SET NX PX, in two variants (FENCING=1 or 0).
 *
 * Both variants follow the Redis documentation's lock pattern: SET key value NX PX ttl to acquire,
 * a Lua script that renews or releases only if the value is still ours, and progress in Redis.
 *
 * FENCING=0: the value is the worker id. Before each action the worker GETs the key and compares;
 *   progress is written with the same compare in a Lua script. The sandbox sink does not check
 *   anything (a filesystem or a provider's API does not know about Redis).
 * FENCING=1: every acquire also INCRs a per-job counter; the counter value is the fencing token. The
 *   token is sent with every sandbox write and the sink refuses lower tokens (the textbook fix, which
 *   needs a sink that checks tokens); progress is written only if the token is the current one.
 *
 * Expiry is Redis's own clock (PX), so worker clock skew does not matter. One Redis, no Redlock.
 */
import { Redis } from 'ioredis';
import { cfg, env, runHandRolled, type HandRolledLease } from '../common.js';

const fencing = env('FENCING', '0') === '1';
const redis = new Redis(env('BENCH_REDIS_URL'), { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
const K = { lease: `lease:${cfg.job}`, fence: `fence:${cfg.job}`, progress: `progress:${cfg.job}`, done: `done:${cfg.job}` };

let mine = '';

// KEYS[1]=lease ARGV[1]=value ARGV[2]=ttl: renew only if the value is still ours.
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
// KEYS[1]=lease KEYS[2]=progress ARGV[1]=value ARGV[2]=k: record progress only if the value is still ours.
const RECORD = `if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[2], ARGV[2]) return 1 else return 0 end`;
// KEYS[1]=fence KEYS[2]=progress ARGV[1]=token ARGV[2]=k: record progress only if the token is the newest.
const RECORD_FENCED = `if tonumber(redis.call('get', KEYS[1])) == tonumber(ARGV[1]) then redis.call('set', KEYS[2], ARGV[2]) return 1 else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

const lease: HandRolledLease = {
  async acquire() {
    const value = `${cfg.worker}:${Date.now()}:${Math.random()}`;
    const ok = await redis.set(K.lease, value, 'PX', cfg.ttlMs, 'NX');
    if (ok !== 'OK') return null;
    mine = value;
    return fencing ? Number(await redis.incr(K.fence)) : 0;
  },
  async renew() {
    return Number(await redis.eval(RENEW, 1, K.lease, mine, String(cfg.ttlMs))) === 1;
  },
  async check(token) {
    if ((await redis.get(K.lease)) !== mine) return false;
    return fencing ? Number(await redis.get(K.fence)) === token : true;
  },
  async progress() {
    return Number((await redis.get(K.progress)) ?? 0);
  },
  async record(token, k) {
    const r = fencing ? await redis.eval(RECORD_FENCED, 2, K.fence, K.progress, String(token), String(k)) : await redis.eval(RECORD, 2, K.lease, K.progress, mine, String(k));
    return Number(r) === 1;
  },
  async finish() {
    await redis.set(K.done, '1');
    await redis.eval(RELEASE, 1, K.lease, mine);
  },
  async isFinished() {
    return (await redis.get(K.done)) === '1';
  },
  close: async () => void redis.disconnect(),
};

await runHandRolled(lease, { fencedSink: fencing });
