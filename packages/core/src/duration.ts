import { ValidationError } from './errors.js';

const UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parse "500ms", "30s", "15m", "1h", "2d", "1w", "1h30m" or a number of milliseconds. */
export function parseDuration(input: string | number | undefined | null, fallbackMs?: number): number {
  if (input === undefined || input === null || input === '') {
    if (fallbackMs === undefined) throw new ValidationError('Duration is required');
    return fallbackMs;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) throw new ValidationError(`Invalid duration: ${input}`);
    return Math.round(input);
  }
  const s = input.trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)/g;
  let total = 0;
  let consumed = '';
  for (const m of s.matchAll(re)) {
    total += Number(m[1]) * UNITS[m[2]];
    consumed += m[0];
  }
  if (consumed.replace(/\s/g, '') !== s.replace(/\s/g, '') || consumed === '') {
    throw new ValidationError(`Invalid duration "${input}". Use forms like 30s, 15m, 1h, 2d.`);
  }
  return Math.round(total);
}
