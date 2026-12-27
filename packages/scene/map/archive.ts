/** Offline Bun counterpart to export.py --archive. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { circuits } from '@stint/replay-core/catalog';

export function stageArchiveMaps(output: string) {
  const maps = join(output, 'maps');
  mkdirSync(maps, { recursive: true });
  for (const { id, round } of circuits) {
    if (round) continue;
    const base = join(import.meta.dir, 'atlas', id);
    const doc = JSON.parse(gunzipSync(new Uint8Array(readFileSync(base + '.json.gz'))).toString());
    const ortho = JSON.parse(readFileSync(base + '.json', 'utf8'));
    const photo = new Uint8Array(readFileSync(base + '.jpg'));
    if (doc.id !== id || doc.version !== 1 || photo.length !== ortho.bytes ||
        createHash('sha256').update(photo).digest('hex') !== ortho.sha256) throw Error('Invalid archive data for ' + id);
    writeFileSync(join(maps, id + '.jpg'), photo);
    writeFileSync(join(maps, id + '.json'), JSON.stringify({ ...doc, ortho }));
  }
}
if (import.meta.main) stageArchiveMaps(resolve(import.meta.dir, '../../../workers/public/data'));
