/**
 * A throwaway Postgres for local smoke runs (embedded-postgres). Published numbers never come from
 * it: they come from the Docker Postgres in bench/docker-compose.yml on a Linux runner.
 */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import EmbeddedPostgres from 'embedded-postgres';

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

export async function startEmbeddedPg(dir: string): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {}, onError: () => {}, postgresFlags: ['-c', 'max_connections=400'] });
  await pg.initialise();
  await pg.start();
  return { url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`, stop: () => pg.stop() };
}
