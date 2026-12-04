/**
 * Writes the machine-readable protocol files from the code that serves them, so they cannot drift:
 *   openapi.json     the HTTP contract (route table + the zod schemas that validate requests)
 *   schemas/*.json   one JSON Schema per request body, named by operation
 *   errors.json      every error code with why / fix / retry_safe / docs_url
 *   PROTOCOL.md      a copy of docs/protocol.md (the prose specification)
 * `--check` exits 1 if any file is out of date (CI).
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CATALOG } from '@hennesey/core';
import { buildOpenApi } from '@hennesey/local-server';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(PKG, '..', '..');
/** The hosted service's public origin. Self-hosters point clients at their own `hennesey dev` URL. */
export const ORIGIN = 'https://hennesey-udsr.vercel.app';

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

export function generate(): Record<string, string> {
  const api = buildOpenApi(ORIGIN) as { paths: Record<string, Record<string, { operationId: string; requestBody?: { content?: Record<string, { schema?: unknown }> } }>> };
  const files: Record<string, string> = { 'openapi.json': json(api), 'errors.json': json(ERROR_CATALOG) };
  for (const ops of Object.values(api.paths)) {
    for (const op of Object.values(ops)) {
      const schema = op.requestBody?.content?.['application/json']?.schema;
      if (schema) files[`schemas/${op.operationId}.json`] = json({ $schema: 'https://json-schema.org/draft/2020-12/schema', title: op.operationId, ...(schema as object) });
    }
  }
  files['PROTOCOL.md'] = readFileSync(join(ROOT, 'docs', 'protocol.md'), 'utf8').replace(/\r\n/g, '\n');
  return files;
}

function read(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function existingSchemas(): string[] {
  try {
    return readdirSync(join(PKG, 'schemas')).map((f) => `schemas/${f}`);
  } catch {
    return [];
  }
}

export function stale(files = generate()): string[] {
  const out = Object.entries(files)
    .filter(([name, text]) => read(join(PKG, name)) !== text)
    .map(([name]) => name);
  for (const f of existingSchemas()) if (!(f in files)) out.push(`${f} (no longer generated)`);
  return out;
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('protocol/scripts/build.ts')) {
  const files = generate();
  if (process.argv.includes('--check')) {
    const bad = stale(files);
    if (bad.length) {
      console.error(`packages/protocol is out of date (${bad.join(', ')}): run pnpm protocol`);
      process.exit(1);
    }
    console.log('packages/protocol is current');
  } else {
    rmSync(join(PKG, 'schemas'), { recursive: true, force: true });
    mkdirSync(join(PKG, 'schemas'), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(PKG, name), text);
    console.log(`wrote ${Object.keys(files).length} protocol files`);
  }
}
