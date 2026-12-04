import { ValidationError, type ProviderName, type SandboxAdapter } from '@hennesey/core';
import { DaytonaAdapter } from './daytona.js';
import { DockerAdapter } from './docker.js';
import { E2BAdapter } from './e2b.js';
import { FlySpritesAdapter } from './fly.js';
import { LocalAdapter } from './local.js';
import { MockAdapter } from './mock.js';

export { MockAdapter, type MockAdapterOptions } from './mock.js';
export { LocalAdapter, type LocalAdapterOptions } from './local.js';
export { DockerAdapter, type DockerAdapterOptions } from './docker.js';
export { E2BAdapter, type E2BAdapterOptions } from './e2b.js';
export { FlySpritesAdapter, type FlySpritesAdapterOptions } from './fly.js';
export { DaytonaAdapter } from './daytona.js';
export * from './portable.js';
export { SandboxJanitor, cleanupSandboxes, type CleanupResult } from './janitor.js';
export { realProvidersRequested } from './real-providers.js';

/** Build an adapter from its config block in hennesey.config.yaml (`providers.<name>`). */
export function createAdapter(provider: ProviderName, config: Record<string, unknown> = {}): SandboxAdapter {
  switch (provider) {
    case 'mock':
      return new MockAdapter({ latencyMs: config.latency_ms as number | undefined });
    case 'local':
      return new LocalAdapter({ root: config.root as string | undefined });
    case 'docker':
      return new DockerAdapter({ image: config.image as string | undefined });
    case 'e2b':
      return new E2BAdapter({ apiKey: config.api_key as string | undefined, template: config.template as string | undefined, timeoutMs: config.timeout_ms as number | undefined });
    case 'fly':
      return new FlySpritesAdapter({ token: config.token as string | undefined, baseUrl: config.base_url as string | undefined });
    case 'daytona':
      return new DaytonaAdapter({ apiKey: config.api_key as string | undefined });
    default:
      throw new ValidationError(`Unknown provider "${String(provider)}"`);
  }
}
