import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { populateMapImagery } from '../portable';
import calibration from '../atlas/imagery.json';

function atlas(id: string) {
  const bytes = readFileSync(join(import.meta.dir, '../atlas', id + '.json.gz'));
  return JSON.parse(gunzipSync(new Uint8Array(bytes)).toString('utf8'));
}

test('all portable map calibrations use the survey origin and retain image credits', () => {
  expect(Object.keys(calibration)).toHaveLength(23);
  for (const [id, entry] of Object.entries(calibration)) {
    const { origin } = atlas(id);
    expect([entry.latitude, entry.longitude]).toEqual([origin.latitude, origin.longitude]);
    expect(entry.x1 > entry.x0 && entry.z1 > entry.z0).toBe(true);
    expect(entry.source && entry.license).toBeTruthy();
  }
  expect(calibration.spafrancorchamps.source).toContain('SPW');
});

test('only verified venue bytes fill missing maps and a native image takes precedence', () => {
  const root = mkdtempSync(join(tmpdir(), 'stint-map-'));
  try {
    const id = 'monza';
    const maps = join(root, 'maps');
    const venue = join(root, 'venues', id);
    mkdirSync(maps);
    mkdirSync(venue, { recursive: true });
    // Use a byte fixture, the helper does not decode or re-encode the JPEG.
    const data = new Uint8Array([255, 216, 12, 20, 255, 217]);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const path = 'venues/' + id + '/ortho-' + sha256.slice(0, 16) + '.jpg';
    const files = [{ path, bytes: data.length, sha256 }];
    const vector = join(maps, id + '.json');
    const image = join(maps, id + '.jpg');
    const map = atlas(id);
    writeFileSync(vector, JSON.stringify(map));
    writeFileSync(join(venue, 'manifest.json'), JSON.stringify({ id, files, mode: 'portable' }));
    writeFileSync(join(root, path), data.slice(1));
    expect(() => populateMapImagery(root)).toThrow('Damaged aerial');
    expect(existsSync(image)).toBe(false);

    writeFileSync(join(root, path), data);
    expect(populateMapImagery(root)).toBe(1);
    const first = readFileSync(vector, 'utf8');
    expect(JSON.parse(first).ortho).toMatchObject({
      sha256,
      bytes: data.length,
      x0: calibration.monza.x0,
      license: calibration.monza.license,
    });
    expect(new Uint8Array(readFileSync(image))).toEqual(data);
    populateMapImagery(root);
    expect(readFileSync(vector, 'utf8')).toBe(first);

    const native = 'high resolution';
    writeFileSync(image, native);
    map.ortho = {
      ...JSON.parse(first).ortho,
      portable: false,
      bytes: native.length,
      sha256: createHash('sha256').update(native).digest('hex'),
    };
    writeFileSync(vector, JSON.stringify(map));
    expect(populateMapImagery(root)).toBe(0);
    expect(readFileSync(image, 'utf8')).toBe(native);
    expect(readFileSync(vector, 'utf8')).toBe(JSON.stringify(map));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
