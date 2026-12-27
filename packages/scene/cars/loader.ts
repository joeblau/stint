import {
  DataTexture,
  Group,
  InstancedMesh,
  LinearFilter,
  Material,
  Mesh,
  MeshStandardMaterial,
  SRGBColorSpace,
  Texture,
  type BufferGeometry,
  type WebGPURenderer,
} from 'three/webgpu';
import { decodeKTX2 } from '../terrain/ktx2';
import { parseCar1MeshBin } from './car1';
import { buildProceduralCar, fallbackPaint, fallbackWheel } from './fallback';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { carURL, cockpitFiles, detailFiles, overviewFiles, gpuName, meshbinFiles } from './assets';
import type { Driver } from '@stint/replay-core/types';
import { grid } from '@stint/replay-core/catalog';
import { normalizeTeam } from '@stint/replay-core/grid';
import { personalizeAtlas } from './livery';
import { carbonTwill } from './materials';

async function resource(file: string, signal: AbortSignal) {
  const response = await fetch(carURL(file), { signal });
  if (!response.ok) throw new Error(`Failed to load ${file} (${response.status})`);
  return response;
}

export function release(texture: Texture) {
  texture.dispose();
  // Full original cockpit GLBs contain ImageBitmaps managed by GLTFLoader.
  if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) texture.image.close();
}

export function disposeModel(group: Group) {
  const textures = new Set<Texture>(),
    materials = new Set<Material>();
  const geometries = new Set<BufferGeometry>();
  group.traverse((child) => {
    if (!(child instanceof Mesh)) return;
    geometries.add(child.geometry);
    for (const m of Array.isArray(child.material) ? child.material : [child.material]) materials.add(m);
    if (child instanceof InstancedMesh) child.dispose();
  });
  for (const geo of geometries) geo.dispose();
  for (const m of materials) {
    for (const field of Object.values(m)) if (field instanceof Texture) textures.add(field);
    m.dispose();
  }
  for (const tex of textures) release(tex);
  group.removeFromParent();
  group.clear();
}

async function model(file: string, signal: AbortSignal) {
  const response = await resource(file, signal);
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const { scene } = await loader.parseAsync(await response.arrayBuffer(), '');
  if (signal.aborted) {
    disposeModel(scene);
    signal.throwIfAborted();
  }
  return scene;
}

export async function loadCockpit(signal: AbortSignal, renderer?: WebGPURenderer) {
  const group = await model(cockpitFiles[0], signal);
  group.matrixAutoUpdate = false;
  group.visible = false;
  group.name = 'Onboard fairing';
  try {
    signal.throwIfAborted();
    const textures = new Set<Texture>();
    group.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      o.receiveShadow = true;
      if (o.name === 'Halo' && o.material instanceof MeshStandardMaterial && !o.material.map) {
        o.material.map = carbonTwill();
      }
      for (const material of Array.isArray(o.material) ? o.material : [o.material]) {
        for (const field of Object.values(material)) if (field instanceof Texture) textures.add(field);
      }
    });
    // Keep the cockpit lazy. Upload the three twill maps as soon as the GLB
    // finishes decoding, outside the frame that first draws the onboard lens.
    if (renderer) for (const map of textures) renderer.initTexture(map);
  } catch (error) {
    disposeModel(group);
    throw error;
  }
  return group;
}

async function image(file: string, signal: AbortSignal) {
  const response = await resource(file, signal);
  const source = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  if (signal.aborted) {
    source.close();
    signal.throwIfAborted();
  }
  const texture = new Texture(source);
  texture.name = file;
  texture.flipY = false;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  if (!file.includes('orm') && !file.includes('normal')) texture.colorSpace = SRGBColorSpace;
  return texture;
}

export interface Parts {
  body: BufferGeometry;
  flap: BufferGeometry;
  front: BufferGeometry;
  rear: BufferGeometry;
  led?: BufferGeometry;
  paint: Texture;
  wheel: Texture;
  paintORM?: Texture;
  wheelORM?: Texture;
  normal?: Texture;
}

type Shapes = Pick<Parts, 'body' | 'front' | 'rear' | 'flap' | 'led'>;

async function geometry(file: string, detail: boolean, signal: AbortSignal): Promise<Shapes> {
  try {
    const scene = await model(file, signal);
    const mesh = (name: string) => scene.getObjectByName(name) as Mesh | undefined;
    const body = mesh('Body'),
      flap = mesh('Flap'),
      front = mesh('Front'),
      rear = mesh('Rear');
    if (!body || !flap || !front || !rear) {
      disposeModel(scene);
      throw Error('Incomplete car mesh');
    }
    // Geometry ownership passes to the instance batches. Placeholder GLB materials can go.
    const materials = new Set<Material>();
    scene.traverse((child) => {
      if (child instanceof Mesh) {
        for (const m of Array.isArray(child.material) ? child.material : [child.material]) materials.add(m);
      }
    });
    for (const m of materials) m.dispose();
    return {
      body: body.geometry,
      flap: flap.geometry,
      front: front.geometry,
      rear: rear.geometry,
      led: mesh('LED')?.geometry,
    };
  } catch {
    signal.throwIfAborted();
    try {
      const response = await resource(meshbinFiles[Number(detail)], signal);
      return parseCar1MeshBin(await response.arrayBuffer());
    } catch {
      signal.throwIfAborted();
      return buildProceduralCar();
    }
  }
}

async function gpuImage(file: string, signal: AbortSignal, renderer: WebGPURenderer) {
  const bytes = await (await resource(gpuName(file), signal)).arrayBuffer();
  signal.throwIfAborted();
  const map = await decodeKTX2(renderer, bytes);
  if (signal.aborted) {
    release(map);
    signal.throwIfAborted();
  }
  map.name = gpuName(file);
  map.anisotropy = Math.min(renderer.getMaxAnisotropy(), 4);
  return map;
}

async function loadImage(file: string, signal: AbortSignal, renderer?: WebGPURenderer) {
  if (renderer) {
    try {
      return await gpuImage(file, signal, renderer);
    } catch {
      signal.throwIfAborted();
    }
  }
  try {
    return await image(file, signal);
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

interface Entrants {
  drivers: readonly Driver[];
  slots: ReadonlyMap<string, number>;
}

async function loadPaint(file: string, signal: AbortSignal, renderer?: WebGPURenderer, entrants?: Entrants) {
  const custom = entrants?.drivers.some((driver) => {
    const tile = grid[entrants.slots.get(driver.id)!];
    return (
      !tile ||
      driver.id !== tile.id ||
      driver.number !== tile.number ||
      normalizeTeam(driver.team) !== normalizeTeam(tile.team)
    );
  });
  if (!custom || !entrants) return loadImage(file, signal, renderer);
  const base = await loadImage(file, signal);
  if (!base) {
    if (!renderer) return;
    try {
      return await gpuImage(file, signal, renderer);
    } catch {
      signal.throwIfAborted();
      return;
    }
  }
  try {
    const atlas = await personalizeAtlas(base.image as ImageBitmap, entrants.drivers, entrants.slots, signal);
    if (atlas) {
      release(base);
      return atlas;
    }
  } catch {
    if (signal.aborted) {
      release(base);
      signal.throwIfAborted();
    }
  }
  return base;
}

export async function loadParts(
  detail: boolean,
  signal: AbortSignal,
  renderer?: WebGPURenderer,
  entrants?: Entrants,
): Promise<Parts> {
  const [glb, ...files] = detail ? detailFiles.slice(0, 4) : overviewFiles;
  // The two overview WebPs are much smaller than cold-loading Basis + a worker.
  // Zooming in and venue mode still use the compressed atlas and three-band tyre.
  const gpu = detail ? renderer : undefined;
  const [shapes, ...images] = await Promise.allSettled([
    geometry(glb, detail, signal),
    loadPaint(files[0], signal, gpu, entrants),
    ...files.slice(1).map((file) => loadImage(file, signal, gpu)),
  ] as const);
  const textures = images.map((result) => (result.status === 'fulfilled' ? result.value : undefined));
  if (signal.aborted || shapes.status === 'rejected') {
    for (const texture of textures) if (texture) release(texture);
    if (shapes.status === 'rejected') throw shapes.reason;
    for (const part of Object.values(shapes.value)) part?.dispose();
    throw signal.reason;
  }
  return {
    ...shapes.value,
    paint: textures[0] ?? fallbackPaint(),
    wheel: textures[detail ? 2 : 1] ?? fallbackWheel(),
    paintORM: detail ? textures[1] : undefined,
    // Neutral placeholders keep the exact same TSL graph when the fine surface arrives.
    wheelORM: detail ? pixel(255, 189, 23) : undefined,
    normal: detail ? pixel(128, 128, 255) : undefined,
  };
}

function pixel(r: number, g: number, b: number) {
  const map = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1);
  // Match the streamed tyre maps so WebGPU compiles a filterable sampler.
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  return map;
}

/** Deferred until the first venue frame or a detailed car draw on the map.
 * These auxiliary maps are never needed for overview-only races. */
export async function streamTyres(signal: AbortSignal, renderer?: WebGPURenderer) {
  const [orm, normal] = await Promise.allSettled([
    loadImage(detailFiles[4], signal, renderer),
    loadImage(detailFiles[5], signal, renderer),
  ]);
  const maps = {
    orm: orm.status === 'fulfilled' ? orm.value : undefined,
    normal: normal.status === 'fulfilled' ? normal.value : undefined,
  };
  if (signal.aborted) {
    if (maps.orm) release(maps.orm);
    if (maps.normal) release(maps.normal);
    return;
  }
  return maps;
}
