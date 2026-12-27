import { decode, type DecodeRequest } from "./decode";
import { IntegrityError } from "./download";

self.onmessage = async ({ data: request }: MessageEvent<DecodeRequest>) => {
  const { id } = request;
  try {
    const data = await decode(request);
    const transfer = [data.poses.buffer, data.telemetry.buffer];
    if (data.detailIndex) transfer.push(data.detailIndex.buffer);
    if (data.contactIndex) transfer.push(data.contactIndex.buffer);
    self.postMessage({ id, data }, { transfer });
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : "Unable to decode replay data.",
      integrityFailed: error instanceof IntegrityError,
    });
  }
};
self.postMessage("ready");
