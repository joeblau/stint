import { MAX_MANIFEST_BYTES, parseManifest, type ReplayManifest } from "@stint/replay-core/history/wire";
import { sha256 } from "@stint/replay-core/hash";
import { IntegrityError } from "./download";

/** Swift Wire.Manifest.digest() hashes the canonical UTF-8 JSON with an
 * empty revision value. Preserve its exact numbers, not JS re-encoding. */
export async function readManifest(bytes: Uint8Array, circuitId: string): Promise<ReplayManifest> {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("Replay manifest is too large.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const manifest = parseManifest(JSON.parse(text), circuitId);
  const source = text.replace(`"revision":"${manifest.revision}"`, '"revision":""');
  if (source === text || await sha256(new TextEncoder().encode(source)) !== manifest.revision) {
    throw new IntegrityError("Replay manifest failed its integrity check.");
  }
  return manifest;
}
