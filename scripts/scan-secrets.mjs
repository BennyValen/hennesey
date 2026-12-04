#!/usr/bin/env node
// Secret scanner, run by the git pre-commit hook (`--staged`) and in CI (all files).
// Blocks commits that contain API keys, private keys, database passwords or .env files.
// To allow a deliberate false positive, put `hennesey-allow-secret` on the same line.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const staged = process.argv.includes('--staged');

const RULES = [
  { name: 'private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Supabase secret key', re: /\bsb_secret_[A-Za-z0-9_-]{16,}/ },
  { name: 'JWT (e.g. Supabase service_role key)', re: /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/ },
  { name: 'Hennesey API key', re: /\bhk_(?!local_dev_key_not_secret)[0-9a-z]{40}\b/ },
  { name: 'E2B API key', re: /\be2b_[0-9a-f]{30,}\b/ },
  { name: 'OpenAI key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'PyPI token', re: /\bpypi-[A-Za-z0-9_-]{50,}/ },
  { name: 'Slack webhook', re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/ },
  { name: 'Fly/Sprites token', re: /\bFlyV1 [A-Za-z0-9_+/=-]{20,}/ },
  {
    name: 'database URL with password',
    re: /postgres(?:ql)?:\/\/[^:\s/]+:(?!\[|<|\$\{|YOUR|your|password|PASSWORD|postgres@|pass@)[^@\s]{6,}@(?!localhost|127\.0\.0\.1)/,
  },
];

const BLOCKED_FILES = [/(^|\/)\.env(\.[^/]*)?$/, /\.pem$/, /\.key$/, /(^|\/)credentials\.json$/];
const ALLOWED_FILES = [/(^|\/)\.env\.example$/, /scripts\/scan-secrets\.mjs$/, /pnpm-lock\.yaml$/];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

let files;
try {
  files = (staged ? git(['diff', '--cached', '--name-only', '--diff-filter=ACM']) : git(['ls-files', '-co', '--exclude-standard']))
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
} catch {
  console.error('scan-secrets: not a git repository; nothing to scan.');
  process.exit(0);
}

const problems = [];
for (const f of files) {
  if (ALLOWED_FILES.some((re) => re.test(f))) continue;
  if (BLOCKED_FILES.some((re) => re.test(f))) {
    problems.push(`${f}: this kind of file usually holds secrets and must not be committed`);
    continue;
  }
  let content;
  try {
    content = staged ? git(['show', `:${f}`]) : readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  if (content.includes('\u0000')) continue; // binary
  content.split('\n').forEach((line, i) => {
    if (line.includes('hennesey-allow-secret')) return;
    for (const r of RULES) if (r.re.test(line)) problems.push(`${f}:${i + 1}: looks like a ${r.name}`);
  });
}

if (problems.length) {
  console.error('\nSecret scan FAILED. These look like secrets:\n');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('\nPut secrets in .env (never committed) or your hosting provider\'s environment settings.');
  console.error('If this is a false positive, add the comment "hennesey-allow-secret" on that line.\n');
  process.exit(1);
}
console.log(`scan-secrets: ${files.length} file(s) clean.`);
