export async function verifySeed(input: File | File[], name: string | undefined, expected: string, signal?: AbortSignal, torrentFile?: Uint8Array) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./verify-seed.worker.js", import.meta.url), { type: "module" });
  const files = Array.isArray(input) ? input : [input];
  const paths = files.map(file => (file as File & { fullPath?: string }).fullPath);
  let cancel: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      worker.onerror = () => reject(new Error("Could not read the selected file."));
      worker.onmessage = ({ data }: MessageEvent<{ hash?: string; error?: string }>) => {
        if (data.error) reject(new Error(data.error));
        else if (data.hash !== expected) reject(new Error("Please select the originally shared file."));
        else resolve();
      };
      worker.postMessage({ files, paths, name, expected, torrentFile });
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    worker.terminate();
  }
}
