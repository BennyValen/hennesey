/**
 * Blob storage for Hennesey-portable workspace snapshots (tar.gz + manifest).
 * Local mode stores them in memory or as files on disk (FsBlobStore in ./node.ts).
 */

export interface TransferTarget {
  method: 'PUT' | 'GET' | 'POST';
  /** Absolute URL, or a path relative to the server (starting with /v1/). */
  url: string;
  headers: Record<string, string>;
}

export interface BlobStore {
  readonly kind: string;
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Direct-to-storage upload target. Null or absent = upload through the server. */
  uploadTarget?(key: string): Promise<TransferTarget | null>;
  downloadTarget?(key: string): Promise<TransferTarget | null>;
}

export class MemoryBlobStore implements BlobStore {
  readonly kind = 'memory' as const;
  private m = new Map<string, Uint8Array>();
  async put(key: string, data: Uint8Array) {
    this.m.set(key, new Uint8Array(data));
  }
  async get(key: string) {
    return this.m.get(key) ?? null;
  }
  async delete(key: string) {
    this.m.delete(key);
  }
}
