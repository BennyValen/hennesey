import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/temporal.ts', 'src/inngest.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  target: 'node22',
  sourcemap: true,
  external: ['@temporalio/activity', 'inngest'],
});
