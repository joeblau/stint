import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readLights } from './survey';

export const archiveDirectory = resolve(import.meta.dir, '../../../unreal/StintUE5/Content/ArchiveSurveys');

/** Keep partial copies map-only. Detailed geometry and hash checks run in the exporter. */
export function archiveSurveys(dir = archiveDirectory): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const id = /^([a-z0-9]+)-track-manifest\.json$/.exec(name)?.[1];
    if (!id) return [];
    const stem = join(dir, id[0].toUpperCase() + id.slice(1));
    const length = (kind: string) => statSync(stem + kind + '.bin').size;
    try {
      const survey = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const n = survey.stationCount;
      if (survey.circuitID !== id || !Number.isSafeInteger(n) || n <= 2 ||
          length('Road') !== n * 20 || length('Line') !== n * 20 || length('Bank') !== n * 12 ||
          length('Pit') <= 32 || length('Pit') % 16 !== 0) return [];
      const contact = readFileSync(stem + 'Contact.bin');
      if (contact.toString('ascii', 0, 4) !== 'STRD' || contact.readUInt32LE(4) !== 1 ||
          contact.length !== 16 + 40 * contact.readUInt32LE(8) || contact.length <= 16) return [];
      readLights(readFileSync(stem + 'Signals.bin'));
      return [id];
    } catch {
      return [];
    }
  }).sort();
}
