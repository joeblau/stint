/** The tracked fixtures hold the calibrated season in a clean checkout.
 * Brotli wraps a little-endian length, UTF-8 JSON, then GLBs, instance tables
 * and images in manifest order. Textures shared by venues are stored once.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { verifyManifest, type VenueFile, type VenueManifest } from '../../../packages/scene/terrain/schema';

const bundles = join(import.meta.dir, 'bundles');
const shared = (file: VenueFile) => file.path.startsWith('venues/common/');
export const raw = (bytes: Buffer) => new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
export const sha = (bytes: Buffer | string) =>
  createHash('sha256')
    .update(typeof bytes === 'string' ? bytes : raw(bytes))
    .digest('hex');

export function write(path: string, bytes: Uint8Array | string) {
  mkdirSync(dirname(path), { recursive: true });
  const staging = path + '.tmp-' + process.pid;
  writeFileSync(staging, bytes);
  renameSync(staging, path);
}

export function saveFile(folder: string, file: VenueFile, bytes: Buffer) {
  const path = join(folder, file.path);
  if (bytes.length !== file.bytes || sha(bytes) !== file.sha256) throw Error('Damaged scene file ' + file.path);
  if (!existsSync(path) || sha(readFileSync(path)) !== file.sha256) write(path, raw(bytes));
}

type Header = VenueManifest | { id: 'common'; files: VenueFile[] };

function contents(header: Header) {
  return header.files.filter(file => shared(file) === (header.id === 'common'));
}

export function saveBundle(header: Header, folder: string) {
  const info = Buffer.from(JSON.stringify(header));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(info.length);
  const files = contents(header).map(file => readFileSync(join(folder, file.path)));
  const bytes = Buffer.concat([size, info, ...files].map(raw));
  const compressed = brotliCompressSync(raw(bytes), { params: { [constants.BROTLI_PARAM_QUALITY]: 7 } });
  write(join(bundles, header.id + '.br'), raw(compressed));
  return compressed.length;
}

function openBundle(id: string) {
  const bytes = brotliDecompressSync(raw(readFileSync(join(bundles, id + '.br'))));
  let offset = 4 + bytes.readUInt32LE(0);
  const header: Header = JSON.parse(bytes.toString('utf8', 4, offset));
  if (header.id !== id) throw Error('Mismatched venue bundle ' + id);
  const files = new Map<string, Buffer>();
  for (const file of contents(header)) {
    files.set(file.path, bytes.subarray(offset, offset + file.bytes));
    offset += file.bytes;
  }
  if (offset !== bytes.length) throw Error('Incomplete venue bundle ' + id);
  return { header, files };
}

let common: Map<string, Buffer> | undefined;

export function restoreBundle(id: string, inputs: Record<string, string>, folder: string) {
  if (!existsSync(join(bundles, id + '.br')) || !existsSync(join(bundles, 'common.br'))) return;
  const { header, files } = openBundle(id);
  if (!('mode' in header) || header.mode !== 'portable') throw Error('Expected a portable venue ' + id);
  verifyManifest(header, { id, roadSHA256: inputs.road, lineSHA256: inputs.line });
  if (
    header.revision !== sha(JSON.stringify({ ...header, revision: '' })) ||
    header.contactSHA256 !== inputs.contact ||
    Object.entries(inputs).some(([name, value]) => value !== header.inputs[name])
  ) {
    throw Error('Rebuild portable venues after changing the native survey for ' + id);
  }
  common ??= openBundle('common').files;
  for (const file of header.files) {
    const bytes = (shared(file) ? common : files).get(file.path);
    if (!bytes || !file.path.startsWith('venues/')) throw Error('Missing bundled asset ' + file.path);
    saveFile(folder, file, bytes);
  }
  write(join(folder, 'venues', id, 'manifest.json'), JSON.stringify(header));
  return header;
}
