import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Provider keys (E2B_API_KEY, SPRITES_TOKEN, ...) are read from ./.env if present; real env vars win.
try {
  for (const line of readFileSync(r('./.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined && m[2] !== '') process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {
  /* no .env */
}

// Workspace packages resolve to their TypeScript sources in tests (no build needed).
const alias = [
  { find: /^@hennesey\/core$/, replacement: r('./packages/core/src/index.ts') },
  { find: /^@hennesey\/local-server$/, replacement: r('./packages/local-server/src/index.ts') },
  { find: /^@hennesey\/local-server\/(.*)$/, replacement: r('./packages/local-server/src/$1.ts') },
  { find: /^@hennesey\/adapters$/, replacement: r('./packages/adapters/src/index.ts') },
  { find: /^@hennesey\/adapters\/(.*)$/, replacement: r('./packages/adapters/src/$1.ts') },
  { find: /^@hennesey\/integrations$/, replacement: r('./packages/integrations/src/index.ts') },
  { find: /^@hennesey\/integrations\/(.*)$/, replacement: r('./packages/integrations/src/$1.ts') },
  { find: /^@hennesey\/cli$/, replacement: r('./packages/cli/src/index.ts') },
  { find: /^@hennesey\/mcp$/, replacement: r('./packages/mcp/src/index.ts') },
  { find: /^hennesey$/, replacement: r('./packages/sdk-ts/src/index.ts') },
];

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'bench/test/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'failure',
          include: ['tests/**/*.test.ts'],
          environment: 'node',
          testTimeout: 120_000,
          hookTimeout: 120_000,
          // Failure scenarios spawn and kill real processes; keep them from starving each other.
          fileParallelism: false,
        },
      },
    ],
  },
});
