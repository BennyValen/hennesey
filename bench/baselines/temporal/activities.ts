// Activities heartbeat while they run; a worker that dies or freezes stops heartbeating, and Temporal
// retries the activity on another worker once the heartbeat timeout passes. Temporal cannot stop the
// frozen worker itself: when it wakes up, it carries on.
import { Context } from '@temporalio/activity';
import { cfg, charge, chargeExists, point, write } from '../common.js';

async function heartbeating<T>(fn: () => Promise<T>): Promise<T> {
  const t = setInterval(() => Context.current().heartbeat(), cfg.hbMs);
  try {
    return await fn();
  } finally {
    clearInterval(t);
  }
}

export async function chargeStep(i: number): Promise<{ id: string }> {
  return heartbeating(async () => {
    point('before-step', i); // Temporal has no check of its own before the side effect
    point('before-charge', i);
    // Activities should be idempotent: look up first when the API allows it.
    const existing = cfg.mode === 'lookup' ? await chargeExists(i) : null;
    const out = existing ?? (await charge(i, null));
    point('after-charge', i);
    return out;
  });
}

export async function writeStep(i: number): Promise<void> {
  return heartbeating(async () => {
    point('before-write', i);
    await write(i, null);
    point('after-write', i);
  });
}
