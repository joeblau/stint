/** Bun authoring step only. Reuse the venue bundle's calibrated ground image. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VenueManifest } from '../terrain/schema';
import type { Aerial } from './atlas';
import calibration from './atlas/imagery.json';

interface MapDocument {
  version: number;
  id: string;
  origin: { latitude: number; longitude: number };
  ortho?: Aerial & { portable?: boolean };
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * Run after vector maps and venues have been staged into the same data root.
 * Keep intact native exports even if the venue itself is the portable version.
 * Returns the number of maps using the venue imagery, including unchanged files.
 */
export function populateMapImagery(dataDirectory: string): number {
  let count = 0;
  for (const [id, entry] of Object.entries(calibration)) {
    const vector = join(dataDirectory, 'maps', id + '.json');
    const image = join(dataDirectory, 'maps', id + '.jpg');
    const manifest = join(dataDirectory, 'venues', id, 'manifest.json');
    if (!existsSync(vector) || !existsSync(manifest)) continue;

    const text = readFileSync(vector, 'utf8');
    const map: MapDocument = JSON.parse(text);
    const { latitude, longitude, ...bounds } = entry;
    if (
      map.version !== 1 ||
      map.id !== id ||
      map.origin.latitude !== latitude ||
      map.origin.longitude !== longitude
    ) {
      throw Error('Survey origin changed for ' + id + '. Rebuild the map calibrations.');
    }
    const localSize = existsSync(image) ? statSync(image).size : 0;
    if (map.ortho && !map.ortho.portable && localSize === map.ortho.bytes && localSize > 0) continue;

    const venue: VenueManifest = JSON.parse(readFileSync(manifest, 'utf8'));
    if (venue.id !== id) throw Error('Mismatched venue for ' + id);
    // Strict paths keep this authoring step inside the designated data folder.
    const original = 'maps/' + id + '.jpg';
    const asset = venue.files.find(
      (file) =>
        file.path === original ||
        file.path === 'venues/' + id + '/ortho-' + file.sha256.slice(0, 16) + '.jpg',
    );
    if (!asset) {
      if (venue.mode === 'portable') throw Error('Missing portable aerial for ' + id);
      continue;
    }
    if (!/^[a-f0-9]{64}$/.test(asset.sha256)) throw Error('Invalid aerial digest for ' + id);
    const bytes = new Uint8Array(readFileSync(join(dataDirectory, asset.path)));
    const sha256 = digest(bytes);
    if (asset.bytes !== bytes.length || asset.sha256 !== sha256) throw Error('Damaged aerial for ' + id);
    const portable = asset.path !== original;
    if (portable && (localSize !== bytes.length || digest(new Uint8Array(readFileSync(image))) !== sha256)) {
      writeFileSync(image, bytes);
    }
    map.ortho = { ...bounds, bytes: bytes.length, sha256, portable };
    const json = JSON.stringify(map);
    if (json !== text) writeFileSync(vector, json);
    count++;
  }
  return count;
}
