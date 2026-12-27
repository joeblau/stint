/** Maintainer command. Bake the tracked, compressed fallback from the final
 * native film sets. It does not change the site's live asset directory. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VenueFile } from '../../../packages/scene/terrain/schema';
import { raw, saveBundle, write } from './archive';
import { buildVenue, venues, type BakeOptions } from './index';

function thinScenery(rows: Buffer) {
  const keep = [rows.subarray(0, 4)];
  for (let i = 4; i < rows.length; ) {
    const name = rows.toString('utf8', i, i + 16).replace(/\0.*$/, '');
    const count = rows.readUInt32LE(i + 16);
    const end = i + 20 + 32 * count;
    if (name.endsWith('Far') || name === 'Tuft' || name.startsWith('Spectator')) {
      const header = Buffer.from(raw(rows.subarray(i, i + 20)));
      header.writeUInt32LE(Math.ceil(count / 2), 16);
      keep.push(header);
      for (let j = i + 20; j < end; j += 64) keep.push(rows.subarray(j, j + 32));
    } else keep.push(rows.subarray(i, end));
    i = end;
  }
  return Buffer.concat(keep.map(raw));
}

const compact: NonNullable<BakeOptions['compact']> = async (output, road, details, instances) => {
  // Replace the image and instance references before GLBs are serialized.
  output.files.clear();
  for (const [name, parts] of Object.entries({ road, ...details })) {
    for (const part of parts) {
      // Retain the exact calibrated road, paint and prototype coordinates.
      // A <4 mm displacement per axis elsewhere greatly improves compression.
      if (name !== 'road' && name !== 'forest') {
        part.positions = part.positions.map(n => Math.round(n * 128) / 128);
      }
      if (name !== 'road') part.uv = part.uv.map(n => Math.round(n * 1024) / 1024);
    }
  }
  if (!instances) return;
  const data = thinScenery(readFileSync(join(output.folder, instances)));
  return data.length > 4 ? output.file('instances', 'bin', data) : undefined;
};

if (import.meta.main) {
  const folder = mkdtempSync(join(tmpdir(), 'stint-venues-'));
  try {
    const common = new Map<string, VenueFile>();
    const revisions: Record<string, string> = {};
    let bytes = 0;
    for (const id of venues) {
      const manifest = await buildVenue(id, { folder, strict: true, compact });
      revisions[id] = manifest.revision;
      for (const file of manifest.files) {
        if (file.path.startsWith('venues/common/')) common.set(file.path, file);
      }
      const size = saveBundle(manifest, folder);
      bytes += size;
      console.log(id, (size / 1048576).toFixed(2) + ' MiB');
    }
    bytes += saveBundle({ id: 'common', files: [...common.values()] }, folder);
    write(join(import.meta.dir, 'bundles/revisions.json'), JSON.stringify(revisions, null, 2) + '\n');
    console.log(venues.length + ' portable venues · ' + (bytes / 1048576).toFixed(2) + ' MiB');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
