import { decodeChunk, type ChunkLayout, type DecodedChunk } from "@stint/replay-core/history/binary";
import type { ReplayFile } from "@stint/replay-core/history/wire";
import { sha256 } from "@stint/replay-core/hash";
import { IntegrityError } from "./download";

export interface DecodeJob {
  layout: ChunkLayout;
  poses: ArrayBuffer;
  telemetry: ArrayBuffer;
}

export type DecodeRequest = DecodeJob & { id: number };
export type DecodeReply =
  | { id: number; data: DecodedChunk }
  | { id: number; error: string; integrityFailed: boolean };

export async function verify(file: ReplayFile, data: ArrayBuffer) {
  if (file.bytes !== data.byteLength || await sha256(new Uint8Array(data)) !== file.sha256) {
    throw new IntegrityError(`Replay integrity check failed for ${file.path}.`);
  }
}

export async function decode({ layout, poses, telemetry }: DecodeJob): Promise<DecodedChunk> {
  await Promise.all([verify(layout.chunk, poses), verify(layout.chunk.telemetry, telemetry)]);
  return decodeChunk(layout, poses, telemetry);
}
