import { expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { circuits } from '@stint/replay-core/catalog';
import { daylight, raceStart } from '@stint/replay-core/sun';
import { stageArchiveMaps } from '../../../packages/scene/map/archive';
import { decodeAtlas } from '../../../packages/scene/map/atlas';
import { buildCatalog } from '../catalog';
import { archiveSurveys } from './discover';
import { sha } from './archive';
import { buildVenue } from './index';
import { verifyManifest } from '../../../packages/scene/terrain/schema';

const archive = circuits.filter(c => !c.round);
test('all 17 historic maps include survey-aligned buildings, roads, credited imagery and local solar starts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stint-archives-'));
  try {
    expect(archive).toHaveLength(17);
    stageArchiveMaps(dir);
    const { tracks } = buildCatalog();
    for (const c of archive) {
      const track = tracks.find(t => t.id === c.id)!;
      const file = join(dir, 'maps', c.id);
      const atlas = decodeAtlas(track, JSON.parse(readFileSync(file + '.json', 'utf8')));
      expect(atlas.sources.some(row => row[0].includes('OpenStreetMap'))).toBeTrue();
      expect(atlas.buildings.length).toBeGreaterThan(0);
      expect(atlas.buildings.every(b => b.height > 0 && b.height <= 110)).toBeTrue();
      expect(atlas.streets.length).toBeGreaterThan(0);
      expect(atlas.ortho?.sha256).toBe(sha(readFileSync(file + '.jpg')));
      expect(atlas.ortho?.license).toContain('Copernicus');
      const { x0, x1, z0, z1 } = atlas.ortho!;
      expect(track.points.every(p => p.x > x0 && p.x < x1 && p.z > z0 && p.z < z1)).toBeTrue();
      if (c.id === 'jacarepagua') expect(atlas.sources.some(row => row[0].includes('Olympic Park'))).toBeTrue();
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: c.timeZone, hour: 'numeric', hourCycle: 'h23' });
      expect(Number(local.format(raceStart(c)))).toEqual(c.startHour!);
      const sun = daylight(c, 0, 'raceTime');
      if (c.id === 'sakhir') {
        expect(sun).toBeGreaterThan(0);
        expect(sun).toBeLessThan(1);
        expect(daylight(c, 3600, 'raceTime')).toBe(0);
      } else expect(sun).toBe(c.id === 'jeddah' ? 0 : 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('only a complete drop-in survey promotes an archive circuit while preserving its calendar status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stint-survey-'));
  try {
    // Stand in for a future rolled survey using a compatible, calibrated binary set.
    const src = resolve(import.meta.dir, '../../../unreal/StintUE5/Content/FilmRoads');
    const survey = JSON.parse(readFileSync(join(src, 'monza-track-manifest.json'), 'utf8'));
    survey.circuitID = 'imola';
    writeFileSync(join(dir, 'imola-track-manifest.json'), JSON.stringify(survey));
    expect(archiveSurveys(dir)).toEqual([]);
    for (const item of ['Road', 'Bank', 'Line', 'Pit', 'Contact', 'Signals']) {
      copyFileSync(join(src, 'Monza' + item + '.bin'), join(dir, 'Imola' + item + '.bin'));
    }
    expect(archiveSurveys(dir)).toEqual(['imola']);
    const { catalog, tracks } = buildCatalog(dir);
    expect(catalog.circuits.find(c => c.id === 'imola')).toMatchObject({ round: 0, venue: true, is2026: false });
    expect(catalog.circuits.filter(c => c.venue)).toHaveLength(24);
    const manifest = await buildVenue('imola', { folder: dir, archiveRoot: dir, portable: true });
    expect(manifest.mode).toBe('survey');
    const registered = verifyManifest(manifest, tracks.find(t => t.id === 'imola')!);
    expect(registered.get(manifest.road)?.sha256).toBe(sha(readFileSync(join(dir, manifest.road))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
