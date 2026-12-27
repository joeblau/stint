// Exercise the production worker with a single in-memory origin resource.
// Any attempt to upload a pack or request another file fails the test.
import { dataUrl } from "@stint/replay-core/assets";
import type { NativeInput } from "../../lib/offline/stintpack";

const scope = self as unknown as {
  onmessage: (event: MessageEvent) => void;
  postMessage(value: unknown): void;
};

scope.onmessage = async ({ data }: MessageEvent<{ track: string; input: NativeInput }>) => {
  globalThis.fetch = (async (url: RequestInfo | URL, options?: RequestInit) => {
    if (url !== dataUrl("tracks/monza.json") || options?.body) throw new Error("Unexpected request");
    return new Response(data.track);
  }) as typeof fetch;
  try {
    await import("../../lib/offline/stintpack.worker");
    scope.onmessage(new MessageEvent("message", { data: data.input }));
  } catch (error) {
    scope.postMessage({ error: String(error) });
  }
};
