import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/pglite.ts', 'src/node.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node22',
  // No source maps in the published package.
  sourcemap: false,
});
