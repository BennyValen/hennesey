/**
 * The system under test for the performance suite: the open-source control plane (the same lease and
 * journal code as the hosted one; CI checks the two copies match) on a real Postgres.
 *
 *   node --conditions=hennesey-src --import tsx bench/perf/serve.ts --port 8787 [--pg-url URL | --pg embedded] [--pool 20]
 *
 * Prints `READY <url> <api key>` once it accepts requests, then serves until killed.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { createBenchPg, ensureDatabase, resetSchema } from '../lib/pg.js';

function arg(name: string, d?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

export async function startPerfServer(o: { port?: number; pgUrl?: string; embedded?: boolean; pool?: number; database?: string } = {}): Promise<{ cp: LocalControlPlane; close: () => Promise<void>; pgUrl: string }> {
  let url = o.pgUrl;
  let stopPg: (() => Promise<void>) | null = null;
  if (!url && o.embedded) {
    const { startEmbeddedPg } = await import('../lib/embedded-pg.js');
    const pg = await startEmbeddedPg(join(tmpdir(), `hn-perf-pg-${Date.now()}`));
    url = pg.url;
    stopPg = pg.stop;
  }
  if (!url) throw new Error('need --pg-url (or BENCH_PG_URL), or --pg embedded');
  const dbUrl = await ensureDatabase(url, o.database ?? 'perf');
  await resetSchema(dbUrl);
  const db = createBenchPg(dbUrl, { max: o.pool ?? 20, applicationName: 'hennesey-perf' });
  const cp = await startLocalControlPlane({ db, port: o.port ?? 0 });
  return {
    cp,
    pgUrl: dbUrl,
    close: async () => {
      await cp.close();
      if (stopPg) await stopPg();
    },
  };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('bench/perf/serve.ts')) {
  const s = await startPerfServer({ port: Number(arg('port', '8787')), pgUrl: arg('pg-url', process.env.BENCH_PG_URL), embedded: arg('pg') === 'embedded', pool: Number(arg('pool', '20')) });
  process.stdout.write(`READY ${s.cp.url} ${s.cp.apiKey}\n`);
  const stop = () => s.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
