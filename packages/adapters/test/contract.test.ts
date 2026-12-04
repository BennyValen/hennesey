import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaytonaAdapter, DockerAdapter, E2BAdapter, FlySpritesAdapter, LocalAdapter, MockAdapter } from '../src/index.js';
import { adapterContract, realProvidersRequested } from '../src/contract.js';

const localRoot = mkdtempSync(join(tmpdir(), 'hennesey-contract-'));
const dockerAvailable = await DockerAdapter.available();
const real = realProvidersRequested();
const realSkip = (p: string, key: string) =>
  !process.env[key] ? `set ${key} to run against ${p}` : real.includes(p) ? false : `real providers run only with \`pnpm test:providers\``;

adapterContract('mock', () => new MockAdapter());
adapterContract('local', () => new LocalAdapter({ root: localRoot }));
adapterContract('docker', () => new DockerAdapter(), { skip: dockerAvailable ? false : 'docker is not installed or not running' });
adapterContract('e2b', () => new E2BAdapter(), { skip: realSkip('e2b', 'E2B_API_KEY'), timeoutMs: 180_000 });
adapterContract('daytona', () => new DaytonaAdapter(), { skip: realSkip('daytona', 'DAYTONA_API_KEY'), timeoutMs: 180_000 });
adapterContract('fly-sprites', () => new FlySpritesAdapter(), {
  skip: realSkip('fly', 'SPRITES_TOKEN'),
  timeoutMs: 180_000,
});
