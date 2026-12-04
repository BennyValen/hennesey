#!/usr/bin/env node
// Secret scan of the whole git history (brief 10), and optionally of unpacked package folders.
// Uses the same patterns as scripts/scan-secrets.mjs, applied to every line ever added in any commit
// (git log -p --all). Prints the rule, the commit and the file only, never the matched value.
//   node scripts/scan-history.mjs [--dir <unpacked package folder> ...]
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const RULES = [
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/],
  ['Hennesey API key', /\bhk_(?!local_dev_key_not_secret)[0-9a-z]{40}\b/],
  ['E2B API key', /\be2b_[0-9a-f]{30,}\b/],
  ['OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['GitHub token', /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['PyPI token', /\bpypi-[A-Za-z0-9_-]{50,}/],
  ['Slack webhook', /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/],
  ['Fly/Sprites token', /\bFlyV1 [A-Za-z0-9_+/=-]{20,}/],
  ['Polar token', /\bpolar_(?:oat|pat|at)_[A-Za-z0-9]{20,}/],
  ['Resend key', /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}/],
  ['Daytona key', /\bdtn_[A-Za-z0-9]{30,}/],
  ['Vercel token', /\bvercel_[A-Za-z0-9]{24,}/],
  ['database URL with password', /postgres(?:ql)?:\/\/[^:\s/]+:(?!\[|<|\$\{|YOUR|your|password|PASSWORD|postgres@|pass@)[^@\s]{6,}@(?!localhost|127\.0\.0\.1)/],
];
const allowed = (line) => line.includes('hennesey-allow-secret');
const findings = [];

// 1. git history
const log = execFileSync('git', ['log', '-p', '--all', '--no-color', '--format=@@commit %h'], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
let commit = '';
let file = '';
let lines = 0;
for (const line of log.split('\n')) {
  if (line.startsWith('@@commit ')) commit = line.slice(9);
  else if (line.startsWith('+++ b/')) file = line.slice(6);
  else if (line.startsWith('+') && !line.startsWith('+++')) {
    lines++;
    if (allowed(line) || /scan-(secrets|history)\.mjs$/.test(file)) continue;
    for (const [name, re] of RULES) if (re.test(line)) findings.push({ where: 'git', commit, file, rule: name });
  }
}

// 2. unpacked package folders
const dirs = [];
for (let i = 0; i < process.argv.length; i++) if (process.argv[i] === '--dir') dirs.push(process.argv[i + 1]);
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
for (const d of dirs)
  for (const f of walk(d)) {
    const text = readFileSync(f, 'utf8');
    for (const [name, re] of RULES) if (re.test(text)) findings.push({ where: 'package', file: f.replace(d, '').replace(/\\/g, '/'), rule: name });
  }

const uniq = [...new Map(findings.map((x) => [`${x.where}|${x.commit}|${x.file}|${x.rule}`, x])).values()];
console.log(`scanned ${lines} added lines in ${execFileSync('git', ['rev-list', '--all', '--count'], { encoding: 'utf8' }).trim()} commits${dirs.length ? ` and ${dirs.length} package folder(s)` : ''}`);
console.log(uniq.length ? uniq.map((x) => `${x.rule}: ${x.where === 'git' ? `commit ${x.commit} ` : ''}${x.file}`).join('\n') : 'no findings');
