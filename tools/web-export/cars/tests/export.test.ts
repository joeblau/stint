import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import sharp from 'sharp';
import { Mesh, type Group } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { grid } from '@stint/replay-core/catalog';
import { assetURLs, atlasColumns, atlasRows } from '../../../../packages/scene/cars/assets';
import { disposeModel } from '../../../../packages/scene/cars/loader';
import { wheelRadius } from '../../../../packages/scene/cars/pose';
import { exportCars } from '../index';

const source = resolve(import.meta.dir, '../../../../unreal/Assets/miami');
const nativeAvailable = existsSync(join(source, 'MiamiFleet.glb'));

async function load(directory: string, name: string): Promise<Group> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const file = Bun.file(join(directory, name + '.glb'));
  return (await loader.parseAsync(await file.arrayBuffer(), '')).scene;
}

function geometry(group: Group, name: string) {
  const part = group.getObjectByName(name);
  if (!(part instanceof Mesh)) throw Error('Missing mesh ' + name);
  part.geometry.computeBoundingBox();
  return part.geometry;
}

async function checkExport(portable: boolean) {
  const out = mkdtempSync(join(tmpdir(), 'stint-cars-'));
  try {
    const manifest = await exportCars({ out, portable });
    expect(manifest.source).toBe(portable ? 'CAR1' : 'MiamiFleet');
    expect(manifest.drivers).toEqual(grid.map(d => d.id));
    expect(manifest.files.map(f => basename(f.path))).toEqual([...assetURLs.map(url => basename(url)), 'Car-LICENSE.txt']);
    for (const { path, bytes, sha256 } of manifest.files) {
      const source = readFileSync(join(out, basename(path)));
      expect(bytes).toBe(source.byteLength);
      expect(createHash('sha256').update(new Uint8Array(source)).digest('hex')).toBe(sha256);
    }

    const { data, info: { width, height, channels } } = await sharp(join(out, 'liveries.webp'))
      .raw().toBuffer({ resolveWithObject: true });
    expect([width, height]).toEqual([512 * atlasColumns, 512 * atlasRows]);
    const tiles = grid.map((_, i) => {
      const left = 512 * (i % atlasColumns), top = 512 * Math.floor(i / atlasColumns);
      const tile = createHash('sha256');
      for (let y = top; y < top + 512; ++y) {
        const start = (y * width + left) * channels;
        tile.update(data.subarray(start, start + 512 * channels));
      }
      return tile.digest('hex');
    });
    expect(new Set(tiles).size).toBe(grid.length);

    let count = 0;
    for (const level of ['overview', 'detail']) {
      const scene = await load(out, level);
      const body = geometry(scene, 'Body');
      expect(body.getAttribute('position').count).toBeGreaterThan(count);
      count = body.getAttribute('position').count;
      expect(body.boundingBox.min.z).toBeCloseTo(-2.884, 2);
      expect(body.boundingBox.max.y).toBeCloseTo(1.177, 2);
      expect(geometry(scene, 'Flap').boundingBox.min.z).toBeCloseTo(-.257, 2);
      for (const axle of ['Front', 'Rear']) {
        const bounds = geometry(scene, axle).boundingBox;
        expect(bounds.min.y).toBeCloseTo(-wheelRadius, 3);
        expect(bounds.max.y).toBeCloseTo(wheelRadius, 3);
      }
      if (level === 'detail') expect(geometry(scene, 'LED').boundingBox.min.z).toBeGreaterThan(2.4);
      disposeModel(scene);
    }
    if (portable) {
      const cockpit = await load(out, 'cockpit');
      expect(geometry(cockpit, 'Halo').boundingBox.max.y).toBeCloseTo(.966, 3);
      expect(geometry(cockpit, 'Trim').boundingBox.max.y).toBeCloseTo(.969, 3);
      expect(geometry(cockpit, 'Alignment').boundingBox.max.x).toBeCloseTo(.007, 2);
      disposeModel(cockpit);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test('tracked CAR1 assets bake a complete offline fleet and cockpit', () => checkExport(true), 120000);
if (nativeAvailable) {
  test('local Miami fleet retains the same pivots, wheel radius and tile layout', () => checkExport(false), 120000);
}
