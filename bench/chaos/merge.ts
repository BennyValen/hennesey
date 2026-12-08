/**
 * Merge chaos shards into one summary.
 *
 *   node --conditions=hennesey-src --import tsx bench/chaos/merge.ts <dir with shard folders> <out dir>
 *
 * Reads every results.jsonl below the input directory (one per shard), checks that no seed appears
 * twice, and writes summary.json, trials.csv and results.jsonl for the whole run, plus the shards'
 * env.json files (one per runner; they are kept, not averaged).
 */
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { summarize } from './run.js';
import type { TrialResult } from './trial.js';

function find(dir: string, name: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) find(p, name, acc);
    else if (e === name) acc.push(p);
  }
  return acc;
}

const [input, out] = process.argv.slice(2);
if (!input || !out) throw new Error('usage: merge.ts <input dir> <out dir>');
mkdirSync(out, { recursive: true });
const files = find(input, 'results.jsonl');
const results: TrialResult[] = [];
// Random shards must not overlap. A replay of a kept failing seed (a folder named "regressions") is a
// separate execution of the same plan, so it may share a seed with a random trial of the same day
// (seeds are numbered from the date); both are counted.
const seen = new Set<string>();
for (const f of files) {
  const kind = f.replace(/\\/g, '/').includes('regressions') ? 'replay' : 'random';
  for (const line of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line) as TrialResult;
    if (seen.has(`${kind}:${r.seed}`)) throw new Error(`seed ${r.seed} appears twice in ${kind} trials (shards overlap)`);
    seen.add(`${kind}:${r.seed}`);
    results.push(r);
  }
}
results.sort((a, b) => a.seed - b.seed);
const envs = find(input, 'env.json').map((f) => JSON.parse(readFileSync(f, 'utf8')));
writeFileSync(join(out, 'results.jsonl'), results.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(out, 'envs.json'), JSON.stringify(envs, null, 2) + '\n');
const summary = { shards: files.length, env: envs[0] ?? null, ...summarize(results) };
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
const csvs = find(input, 'trials.csv');
if (csvs.length) {
  const [header, ...rows] = csvs.flatMap((f, i) => readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(i === 0 ? 0 : 1));
  writeFileSync(join(out, 'trials.csv'), [header, ...rows].join('\n') + '\n');
}
console.log(`${results.length} trials from ${files.length} shards -> ${out}${existsSync(join(out, 'summary.json')) ? '' : ' (no summary?)'}`);
console.log(JSON.stringify(summary.headline, null, 2));
