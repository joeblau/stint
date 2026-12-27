import type { DecodedChunk } from "@stint/replay-core/history/binary";
import { decode, type DecodeJob, type DecodeReply } from "./decode";
import { IntegrityError } from "./download";

interface Pending {
  resolve: (data: DecodedChunk) => void;
  reject: (error: Error) => void;
}

export function cancelled() {
  return new DOMException("Replay request cancelled.", "AbortError");
}

/** One worker per open race. Wait for startup before transferring ownership
 * so a CSP or browser that blocks workers can use the inline decoder. */
export class ReplayDecoder {
  private worker?: Worker;
  private id = 0;
  private pending = new Map<number, Pending>();
  private ready?: Promise<void>;
  private closed = false;

  constructor() {
    if (typeof Worker === "undefined" || typeof window === "undefined") return;
    try {
      const worker = new Worker(new URL("./decode.worker.ts", import.meta.url), { type: "module", name: "stint-replay" });
      this.worker = worker;
      this.ready = new Promise<void>(resolve => {
        const ready = () => {
          clearTimeout(timer);
          this.ready = undefined;
          resolve();
        };
        const failed = () => {
          ready();
          this.stop(new Error("The replay decoder stopped. Retry to load this section."));
        };
        const timer = setTimeout(failed, 8000);
        worker.onerror = failed;
        worker.onmessageerror = failed;
        worker.onmessage = ({ data: result }: MessageEvent<"ready" | DecodeReply>) => {
          if (result === "ready") return ready();
          const job = this.pending.get(result.id);
          if ("error" in result) job?.reject(result.integrityFailed ? new IntegrityError(result.error) : new Error(result.error));
          else job?.resolve(result.data);
        };
        this.onStop = ready;
      });
    } catch {
      // Worker creation can fail synchronously when embedding the web app.
      this.worker = undefined;
    }
  }

  private onStop?: () => void;

  async decode(input: DecodeJob, signal: AbortSignal): Promise<DecodedChunk> {
    if (signal.aborted || this.closed) throw cancelled();
    const startup = this.ready;
    if (startup) {
      // Scrubbing can supersede several cold seeks before the worker's
      // script finishes downloading. Release their buffers immediately.
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(cancelled());
        signal.addEventListener("abort", abort, { once: true });
        void startup.then(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        });
      });
    }
    if (signal.aborted || this.closed) throw cancelled();
    const worker = this.worker;
    if (!worker) return decode(input);
    const id = ++this.id;
    const abort = () => this.pending.get(id)?.reject(cancelled());
    try {
      return await new Promise<DecodedChunk>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        signal.addEventListener("abort", abort, { once: true });
        worker.postMessage({ id, ...input }, [input.poses, input.telemetry]);
      });
    } finally {
      signal.removeEventListener("abort", abort);
      this.pending.delete(id);
    }
  }

  private stop(reason: Error) {
    this.onStop?.();
    this.onStop = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    for (const job of this.pending.values()) job.reject(reason);
    this.pending.clear();
  }

  dispose() {
    this.closed = true;
    this.stop(cancelled());
  }
}
