type Handler = (...args: any[]) => void;

/** Minimal typed event emitter (no Node dependency). */
export class Emitter<E extends Record<string, (...args: any[]) => void>> {
  private handlers = new Map<keyof E, Set<Handler>>();
  on<K extends keyof E>(event: K, fn: E[K]): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn as Handler);
    return () => set!.delete(fn as Handler);
  }
  once<K extends keyof E>(event: K, fn: E[K]): () => void {
    const off = this.on(event, ((...args: any[]) => {
      off();
      (fn as Handler)(...args);
    }) as E[K]);
    return off;
  }
  emit<K extends keyof E>(event: K, ...args: Parameters<E[K]>): boolean {
    const set = this.handlers.get(event);
    if (!set || set.size === 0) return false;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch {
        /* listener errors must not break the SDK */
      }
    }
    return true;
  }
  listenerCount(event: keyof E): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
