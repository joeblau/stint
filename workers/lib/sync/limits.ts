export const audioLimit = 25_000_000;
export const jsonLimit = 100_000_000;
export const totalAudioLimit = 64_000_000;
export const totalSamplesLimit = 1_500_000;
export const totalTelemetryLimit = 3_000_000;
export const replayJsonLimit = 256_000_000;

export interface DownloadBudgets {
  totalAudioLimit: number;
  totalSamplesLimit: number;
  totalTelemetryLimit: number;
  replayJsonLimit: number;
}

export const defaultBudgets: DownloadBudgets = {
  totalAudioLimit,
  totalSamplesLimit,
  totalTelemetryLimit,
  replayJsonLimit,
};
export function audioURL(input: string) {
  const url = new URL(input);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.host !== "livetiming.formula1.com" ||
    url.username ||
    url.password ||
    !/\.(mp3|m4a|aac|wav|ogg)$/i.test(url.pathname)
  )
    throw Error("Untrusted team radio URL.");
  url.protocol = "https:";
  return url.href;
}
export function bounded(stream: ReadableStream<Uint8Array>, limit: number) {
  let bytes = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if ((bytes += chunk.byteLength) > limit) throw RangeError("OpenF1 response exceeds size limit.");
        controller.enqueue(chunk);
      },
    }),
  );
}
