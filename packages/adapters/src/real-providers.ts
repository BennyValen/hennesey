/**
 * Which real (networked, billed) providers a test or benchmark run may use. None unless
 * HENNESEY_REAL_PROVIDERS is set, so `pnpm test` stays offline and free even when `.env` holds keys.
 *   HENNESEY_REAL_PROVIDERS=auto        every provider whose key is present (what `pnpm test:providers` uses)
 *   HENNESEY_REAL_PROVIDERS=e2b,fly     exactly these (`local` runs the same suites on the local adapter)
 */
export function realProvidersRequested(env: Record<string, string | undefined> = process.env): string[] {
  const raw = (env.HENNESEY_REAL_PROVIDERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!raw.includes('auto')) return raw;
  const fromKeys = [env.E2B_API_KEY ? 'e2b' : null, env.SPRITES_TOKEN ? 'fly' : null, env.DAYTONA_API_KEY ? 'daytona' : null].filter((p): p is string => p !== null);
  return [...new Set([...fromKeys, ...raw.filter((r) => r !== 'auto')])];
}
