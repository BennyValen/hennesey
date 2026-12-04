// Runs the Python SDK tests (pytest) against a local control plane.
// Skips (with a clear message) when Python or pytest is not installed, so `pnpm test`
// still works on machines without Python.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'packages', 'sdk-py');
if (!existsSync(join(pkg, 'tests'))) {
  console.log('test-python: no Python tests yet, skipping.');
  process.exit(0);
}
const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
const python = candidates.find((c) => spawnSync(c, ['-c', 'import pytest'], { stdio: 'ignore' }).status === 0);
if (!python) {
  const msg = 'test-python: SKIPPED - Python with pytest not found. Install Python 3.10+ and run: python -m pip install -e "packages/sdk-py[test]"';
  if (process.env.CI) {
    console.error(msg);
    process.exit(1);
  }
  console.warn(msg);
  process.exit(0);
}
const r = spawnSync(python, ['-m', 'pytest', '-q', 'tests'], { cwd: pkg, stdio: 'inherit', env: { ...process.env, HENNESEY_REPO_ROOT: root, PYTHONPATH: join(pkg, 'src') } });
process.exit(r.status ?? 1);
