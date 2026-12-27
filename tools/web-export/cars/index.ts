#!/usr/bin/env bun
/**
 * bun tools/web-export/cars/index.ts [--portable] [--out DIR]
 * Uses local fleet geometry when present. --portable needs only tracked inputs.
 * Never modifies native assets or launches Unreal.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import sharp from 'sharp';
import { grid } from '@stint/replay-core/catalog';
import {
  atlasColumns,
  atlasRows,
  cockpitFiles,
  detailFiles,
  overviewFiles,
  meshbinFiles,
  gpuFiles,
  textureFiles,
} from '../../../packages/scene/cars/assets';
import { encodeKTX2 } from '../ktx2';
import { pack, Source } from '../venues/glb';
import { fallbackCockpit, readCar, readDetail, readFleet } from './model';
import { paint, roughnessMap, wheelPaint } from './paint';

const root = resolve(import.meta.dir, '../../..');
const models = join(root, 'apple/Stint/Resources/Car');
const native = join(root, 'unreal/Assets/miami');
const fleetPath = join(native, 'MiamiFleet.glb');
const cockpitPath = join(native, 'MiamiCockpit.glb');
const defaultOut = join(root, 'workers/public/data/cars');

async function atlas(paints: Buffer[], size: number) {
  const tiles = await Promise.all(
    paints.map(async (p, i) => ({
      input: await sharp(p).resize(size, size).removeAlpha().png().toBuffer(),
      left: (i % atlasColumns) * size,
      top: Math.floor(i / atlasColumns) * size,
    })),
  );
  return sharp({ create: { width: atlasColumns * size, height: atlasRows * size, channels: 3, background: '#16181e' } })
    .composite(tiles)
    .webp({ lossless: true, effort: 2 })
    .toBuffer();
}

async function tyres(slick: Buffer, rolling: Buffer, racing: Buffer, size: number) {
  // Each speed band is a complete authored texture, indexed by replay velocity in the wheel shader.
  const height = size / 2;
  const layers = await Promise.all(
    [slick, rolling, racing].map(async (p, i) => ({
      input: await sharp(p).resize(size, height, { fit: 'fill' }).removeAlpha().png().toBuffer(),
      left: 0,
      top: i * height,
    })),
  );
  return sharp({ create: { width: size, height: 3 * height, channels: 3, background: '#222328' } })
    .composite(layers)
    .webp({ quality: 93, effort: 3 })
    .toBuffer();
}

export async function exportCars({ portable = false, out = defaultOut } = {}) {
  if (grid.length > atlasColumns * atlasRows || !grid.length) throw Error('Invalid number of liveries');
  const fleet = !portable && existsSync(fleetPath) ? new Source(fleetPath) : undefined;
  const cockpit = !portable && existsSync(cockpitPath);
  function texture(name: string) {
    const index = fleet!.doc.textures.findIndex((t) => fleet!.doc.images[t.source].name === 'TX_miami_' + name);
    if (index === -1) throw Error('Missing fleet texture ' + name);
    return fleet!.image(index).bytes;
  }
  await MeshoptEncoder.ready;
  const paints = grid.map((d, i) => (fleet ? texture(d.id) : paint(d, grid[i - 1]?.team === d.team)));
  const low = readCar(join(models, 'car-overview.meshbin'));
  const high = fleet ? readFleet(fleet) : readDetail(join(models, 'car-detail.meshbin'));
  const wheel = wheelPaint(),
    moving = wheelPaint(true);
  const solid = (background: string) =>
    sharp({ create: { width: 8, height: 8, channels: 3, background } })
      .webp({ lossless: true })
      .toBuffer();
  const files = await Promise.all([
    pack(low, { terrain: false }),
    atlas(paints, 128),
    sharp(wheel).resize(256).webp({ quality: 95 }).toBuffer(),
    pack(high, { terrain: false }),
    atlas(paints, 512),
    fleet ? texture('PaintORM') : roughnessMap(),
    fleet
      ? tyres(texture('SlickColor'), texture('RollingColor'), texture('RacingColor'), 2048)
      : tyres(wheel, moving, moving, 1024),
    fleet ? sharp(texture('SlickORM')).resize(1024).webp({ quality: 88 }).toBuffer() : solid('#ffad1a'),
    fleet ? sharp(texture('SlickNormal')).resize(1024).webp({ quality: 88 }).toBuffer() : solid('#8080ff'),
    cockpit ? readFileSync(cockpitPath) : fallbackCockpit(),
    ...meshbinFiles.map((name) => readFileSync(join(models, name))),
  ]);
  const names: string[] = [...overviewFiles, ...detailFiles, ...cockpitFiles, ...meshbinFiles];
  // Encode one at a time to cap peak resident memory even for a full 3072 × 2048 atlas.
  for (const texture of textureFiles) {
    const srgb = !/orm|normal/.test(texture);
    files.push(await encodeKTX2(files[names.indexOf(texture)], srgb, 3072));
  }
  files.push(readFileSync(join(models, 'Car-LICENSE.txt')));
  names.push(...gpuFiles, 'Car-LICENSE.txt');
  if (names.length !== files.length) throw Error('Resource names out of sync');
  mkdirSync(out, { recursive: true });
  function write(name: string, data: string | Uint8Array) {
    const target = join(out, name),
      tmp = target + '.' + process.pid + '.tmp';
    writeFileSync(tmp, data);
    renameSync(tmp, target);
  }
  const manifest = {
    version: 1,
    source: fleet ? 'MiamiFleet' : 'CAR1',
    cockpit: cockpit ? 'MiamiCockpit' : 'tubular',
    drivers: grid.map((d) => d.id),
    files: names.map((name, i) => {
      const bytes = files[i];
      write(name, bytes);
      return { path: 'cars/' + name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }),
  };
  write('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      portable: { type: 'boolean' },
      out: { type: 'string' },
    },
  });
  const result = await exportCars(values);
  console.log(`Cars · ${result.source} + ${result.cockpit} · ${result.drivers.length} liveries`);
  for (const file of result.files) console.log(`${file.path}  ${(file.bytes / 1024).toFixed(1)} KiB`);
}
