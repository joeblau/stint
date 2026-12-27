import type { HistoricalInput } from "@stint/replay-core/history/native";
import type { Folder } from "./folder";

export interface Progress {
  bytes: number;
  total: number;
  stage?: string;
}

export interface NativeInput {
  files: Map<string, File>;
  strictMotion?: boolean;
  preview?: boolean;
}
export type SourceInput = NativeInput | HistoricalInput;

export async function transcode(input: SourceInput, signal: AbortSignal, progress?: (value: Progress) => void) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./stintpack.worker.ts", import.meta.url), {
    type: "module", name: "stint-transcoder",
  });
  let abort: () => void;
  try {
    return await new Promise<Folder>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<Folder | Progress | { error: string }>) => {
        if ("error" in data) reject(new Error(data.error));
        else if ("bytes" in data) progress?.(data);
        else resolve(data);
      };
      worker.onerror = worker.onmessageerror = () => reject(new Error("The replay converter stopped. Select the folder again."));
      worker.postMessage(input, "audio" in input ? [...new Set(Object.values(input.audio ?? {}))] : []);
    });
  } finally {
    signal.removeEventListener("abort", abort!);
    worker.terminate();
  }
}
