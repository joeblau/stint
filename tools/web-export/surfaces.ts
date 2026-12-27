import { gzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decodeSurface } from '../../packages/scene/map/document';

/** Explicit gzip payloads work with byte-for-byte verified and offline file caches. */
export function exportSurfaces(dataDirectory: string) {
  const src = resolve(import.meta.dir, '../../apple/Stint/Resources');
  const maps = join(dataDirectory, 'maps');
  mkdirSync(maps, { recursive: true });
  const names = readdirSync(src).filter((n) => n.endsWith('.surface.geojson'));
  if (names.length !== 40) throw Error('Incomplete circuit surfaces');
  for (const name of names) {
    const file = join(src, name),
      dest = join(maps, name + '.gz');
    if (existsSync(dest) && statSync(dest).mtimeMs > statSync(file).mtimeMs) continue;
    const raw = readFileSync(file, 'utf8');
    try {
      decodeSurface(JSON.parse(raw));
    } catch (e) {
      throw Error(name + ': ' + e);
    }
    writeFileSync(dest, new Uint8Array(gzipSync(raw, { level: 9 })));
  }
  return names.length;
}
