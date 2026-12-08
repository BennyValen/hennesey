/**
 * Merge the performance suites' output folders into one published folder (CI runs the SDK suites and
 * the k6 suites as separate jobs on separate machines).
 *
 *   node --import tsx bench/perf/merge.ts --out bench/results/perf/<date>-linux <sdk-dir> <k6-dir>
 *
 * summary.json gets every suite key of every input (a key present in two inputs is an error), env.json
 * is the first input's machine, and envs.json lists each input's machine by folder name. Raw files are
 * copied as they are.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const args = process.argv.slice(2);
const oi = args.indexOf('--out');
if (oi < 0 || !args[oi + 1]) throw new Error('usage: merge.ts --out <dir> <input-dir>...');
const out = args[oi + 1];
const inputs = args.filter((_, i) => i !== oi && i !== oi + 1);
if (!inputs.length) throw new Error('no input folders');

mkdirSync(out, { recursive: true });
const summary: Record<string, unknown> = {};
const envs: Record<string, unknown> = {};
for (const dir of inputs) {
  const s = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Record<string, unknown>;
  const name = basename(dir);
  envs[name] = s.env ?? (existsSync(join(dir, 'env.json')) ? JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) : null);
  for (const [k, v] of Object.entries(s)) {
    if (k === 'env' || k === 'target' || k === 'smoke') {
      if (k !== 'env' && summary[k] !== undefined && summary[k] !== v) throw new Error(`inputs disagree on ${k}`);
      if (k !== 'env') summary[k] = v;
      continue;
    }
    if (summary[k] !== undefined) {
      if (k === 'rtt') {
        summary[`rtt_${name}`] = v; // each machine measured its own round trip
        continue;
      }
      throw new Error(`suite ${k} is in two inputs`);
    }
    summary[k] = v;
  }
  for (const f of readdirSync(dir)) if (f !== 'summary.json' && f !== 'env.json') cpSync(join(dir, f), join(out, f === 'rtt.json' ? `rtt-${name}.json` : f), { recursive: true });
}
const first = envs[basename(inputs[0])];
writeFileSync(join(out, 'summary.json'), JSON.stringify({ env: first, ...summary }, null, 2) + '\n');
writeFileSync(join(out, 'env.json'), JSON.stringify(first, null, 2) + '\n');
writeFileSync(join(out, 'envs.json'), JSON.stringify(envs, null, 2) + '\n');
console.log(`merged ${inputs.length} folders into ${out}: ${Object.keys(summary).join(', ')}`);
