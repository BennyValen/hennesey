/**
 * The floor: plain retry. No lease, no saved progress. When a worker dies or stops answering, the
 * supervisor starts another one, which runs the whole job again from step 1. This is what a cron job
 * or a queue consumer with redelivery does by default. It is here to show the floor, not as a
 * serious competitor.
 */
import { runHandRolled, type HandRolledLease } from '../common.js';

const noLease: HandRolledLease = {
  acquire: async () => 0,
  renew: async () => true,
  check: async () => true,
  progress: async () => 0,
  record: async () => true,
  finish: async () => undefined,
  isFinished: async () => false,
  close: async () => undefined,
};

await runHandRolled(noLease, { fencedSink: false, lookup: false });
