/** Web Crypto on HTTPS and localhost. Support direct LAN testing on tablets
 * that don't expose SubtleCrypto to an HTTP origin. */
export async function sha256(bytes: Uint8Array): Promise<string> {
  let digest: Uint8Array;
  if (globalThis.crypto?.subtle) {
    const source = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(bytes);
    digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", source));
  } else {
    const hashes = await import("@noble/hashes/sha2.js");
    digest = hashes.sha256(bytes);
  }
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}
