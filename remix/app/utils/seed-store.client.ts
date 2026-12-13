type Result = (error: Error | null, data?: Uint8Array) => void;

// A selected File (or a restored IndexedDB Blob) already contains the hashed
// bytes. Serve piece ranges directly instead of making a second disk copy in
// WebTorrent's default OPFS store. No quota-dependent piece writes can hang
// preparation and a cancelled seed can release the source immediately.
export function seedStore(input: File | File[]) {
  let source: Blob | undefined = new Blob(Array.isArray(input) ? input : [input]);
  return class SeedStore {
    readonly chunkLength: number;
    constructor(chunkLength: number) { this.chunkLength = chunkLength; }
    get(index: number, options: { offset?: number; length?: number } | Result | null, callback?: Result) {
      const done = typeof options === "function" ? options : callback;
      if (!done) return;
      if (!source) return queueMicrotask(() => done(new Error("Seed closed")));
      const range = typeof options === "function" ? null : options;
      const offset = range?.offset ?? 0;
      const start = index * this.chunkLength + offset;
      const end = start + (range?.length ?? this.chunkLength - offset);
      void source.slice(start, end).arrayBuffer().then(
        bytes => done(null, new Uint8Array(bytes)),
        error => done(error),
      );
    }
    // WebTorrent calls load() with the same immutable input it just hashed.
    put(_index: number, _bytes: Uint8Array, done: Result) {
      queueMicrotask(() => done(source ? null : new Error("Seed closed")));
    }
    close(done: Result) {
      source = undefined;
      queueMicrotask(() => done(null));
    }
    destroy(done: Result) { this.close(done); }
  };
}
