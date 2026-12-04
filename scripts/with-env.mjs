// Cross-platform `KEY=value command`: node scripts/with-env.mjs KEY=value [KEY2?=default] -- cmd args...
// `KEY?=value` only sets KEY when it is not already set (so callers can override it).
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const sep = args.indexOf('--');
const env = { ...process.env };
for (const kv of args.slice(0, sep)) {
  const i = kv.indexOf('=');
  const soft = kv[i - 1] === '?';
  const key = kv.slice(0, soft ? i - 1 : i);
  if (soft && env[key]) continue;
  env[key] = kv.slice(i + 1);
}
const [cmd, ...rest] = args.slice(sep + 1);
const r = spawnSync(cmd, rest, { stdio: 'inherit', env, shell: process.platform === 'win32' });
process.exit(r.status ?? 1);
