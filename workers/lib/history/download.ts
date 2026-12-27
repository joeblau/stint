export class IntegrityError extends Error {}

/** A corrupt cached response may be repairable with one clean network read. */
export async function retryCorrupt<T>(load: (reload: boolean) => Promise<T>, signal?: AbortSignal) {
  try {
    return await load(false);
  } catch (error) {
    if (signal?.aborted || !(error instanceof IntegrityError)) throw error;
    return load(true);
  }
}

/** Cap even chunked, transparently decompressed responses before decoding. */
export async function download(url: string, limit: number, signal?: AbortSignal, reload = false) {
  const timeout = AbortSignal.timeout(30_000);
  const request = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, { signal: request, cache: reload ? "reload" : "default", redirect: "error" });
  if (response.status !== 200 || !response.body) throw new Error(`Replay data unavailable (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  const dest = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > limit) {
        await reader.cancel();
        throw new Error("Replay data exceeded its declared size.");
      }
      dest.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return length === limit ? dest.buffer : dest.buffer.slice(0, length);
}
