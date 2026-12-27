import {
  Camera, DataTexture, HalfFloatType, LinearFilter, RepeatWrapping,
  Group,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Vector3,
  type BufferGeometry,
  type WebGPURenderer,
} from 'three/webgpu';
import { sha256 } from '@stint/replay-core/hash';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import { dataUrl } from '@stint/replay-core/assets';
import type { Track } from '@stint/replay-core/types';
import { Scenery, signals } from './instances';
import { SurfaceLibrary } from './materials';
import { TunnelFixtures } from './tunnel';
import { verifyManifest, type VenueManifest } from './schema';

export interface TerrainOptions {
  signal?: AbortSignal;
  quality?: 'low' | 'high';
  renderer?: WebGPURenderer;
  camera?: Camera;
  /** A venue can reserve the initial transfer for road contact and the grid.
   * Its owner resolves this on presentation or cancellation. */
  firstFrame?: Promise<void>;
  baseUrl?: string;
  onProgress?: (fraction: number) => void;
  onChange?: () => void;
  onWarning?: (error: unknown) => void;
}

export interface Terrain {
  group: Group;
  ready: Promise<void>;
  bake?: SurfaceLibrary['bake'];
  environment?: DataTexture;
  floodlights: { x: number; y: number; z: number }[];
  tunnelLights?: Vector3[];
  update(frame: { camera: Camera; time: number; night: number; wetness: number; lights?: number }): void;
  dispose(): void;
}

/** Resolves when every drivable mesh is available for native contact sampling.
 * Decorative layers and textures load progressively on the same abort signal. */
export async function loadTerrain(track: Track, options: TerrainOptions = {}): Promise<Terrain> {
  const url = options.baseUrl ? (path: string) => options.baseUrl!.replace(/\/+$/, '') + '/' + path : dataUrl;
  const response = await fetch(url('venues/' + track.id + '/manifest.json'), { signal: options.signal });
  if (!response.ok) throw Error('Unable to open ' + track.id + ' venue (' + response.status + ')');
  const manifest: VenueManifest = await response.json();
  const files = verifyManifest(manifest, track);
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const group = new Group();
  group.name = track.id + ' venue';
  const low = options.quality === 'low';
  const anisotropy = Math.min(low ? 4 : 8, options.renderer?.getMaxAnisotropy() ?? 4);
  const library = new SurfaceLibrary(track, low, anisotropy, options.renderer, url('basis/'));
  const lenses = signals(group, manifest.lights);
  const tunnels = new TunnelFixtures();
  const geometries = new Set<BufferGeometry>();
  const prototypes: Mesh[] = [];
  let scenery: Scenery | undefined;
  let environment: DataTexture | undefined;
  let loaded = 0;
  const total = manifest.files.reduce((n, file) => n + file.bytes, 0);
  const changed = () => {
    if (!signal.aborted) options.onChange?.();
  };
  const warning =
    options.onWarning ?? ((error: unknown) => console.warn('Optional venue layer unavailable', error));

  async function asset(path: string) {
    const file = files.get(path);
    if (!file) throw Error('Unregistered venue asset');
    const response = await fetch(url(path), { signal });
    if (!response.ok) throw Error('Unable to load ' + path);
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== file.bytes) throw Error('Incomplete asset ' + path);
    if (await sha256(new Uint8Array(bytes)) !== file.sha256) throw Error('Damaged asset ' + path);
    signal.throwIfAborted();
    loaded += bytes.byteLength;
    options.onProgress?.(Math.min(0.99, loaded / total));
    return bytes;
  }
  async function layer(path: string) {
    const bytes = await asset(path);
    const start = performance.now();
    const result = await loader.parseAsync(bytes, '');
    if (typeof window !== 'undefined' && '__stintBench' in window) performance.measure('stint:meshopt', { start });
    for (const node of result.scene.children.slice()) {
      if (!(node instanceof Mesh) || !(node.material instanceof MeshStandardMaterial)) {
        throw Error('Invalid geometry in ' + path);
      }
      if (signal.aborted) {
        node.geometry.dispose();
        node.material.dispose();
        continue;
      }
      geometries.add(node.geometry);
      node.material = library.prepare(node.material, node.geometry);
      if (node.userData.prototypeKey) prototypes.push(node);
      else {
        node.receiveShadow = true;
        node.castShadow =
          /Barrier|[Ss]tand|Gantry|Paddock|Bridge|Overpass|Tunnel|Roof|Buildings|Landmark|PitWall|Trim/.test(
            node.name,
          ) &&
          (!low || !/Buildings|Landmark/.test(node.name));
        node.matrixAutoUpdate = false;
        group.add(node);
        node.updateMatrixWorld(true);
        tunnels.collect(node, track, group);
      }
    }
    signal.throwIfAborted();
    changed();
  }
  function dispose() {
    if (signal.aborted) return;
    options.signal?.removeEventListener('abort', dispose);
    controller.abort();
    lenses.dispose();
    tunnels.dispose();
    environment?.dispose();
    library.dispose();
    for (const g of geometries) g.dispose();
    geometries.clear();
    prototypes.length = 0;
    scenery?.dispose();
    scenery = undefined;
    for (const child of group.children) if (child instanceof InstancedMesh) child.dispose();
    group.removeFromParent();
    group.clear();
  }
  options.signal?.addEventListener('abort', dispose, { once: true });
  try {
    await layer(manifest.road);
  } catch (error) {
    dispose();
    throw error;
  }

  async function loadDetails() {
    if (options.firstFrame) await options.firstFrame;
    if (signal.aborted) return;
    const irradiance = manifest.irradiance ? asset(manifest.irradiance).then(data => {
      signal.throwIfAborted();
      const elevations = track.points.map(p => p.y);
      library.bake.install(data, Math.min(...elevations), Math.max(...elevations));
      group.add(library.bake.probes!);
      changed();
    }).catch(error => { if (!signal.aborted) warning(error); }) : undefined;
    const hdri = manifest.environment && options.renderer ? asset(manifest.environment).then(bytes => {
      signal.throwIfAborted();
      const { data, width, height } = new HDRLoader().parse(bytes);
      environment = new DataTexture(data, width, height, undefined, HalfFloatType);
      environment.minFilter = environment.magFilter = LinearFilter;
      environment.wrapS = RepeatWrapping;
      environment.flipY = true;
      environment.needsUpdate = true;
      changed();
    }).catch(error => { if (!signal.aborted) warning(error); }) : undefined;
    const roadMaps = library.load(asset, signal, changed, warning);
    const eye = options.camera?.position ?? track.points[0];
    const distance = (path: string) => {
      const [x0, z0, x1, z1] = manifest.sectorBounds[path];
      return Math.hypot(Math.max(0, x0 - eye.x, eye.x - x1), Math.max(0, z0 - eye.z, eye.z - z1));
    };
    for (const path of [...manifest.layers].sort((a, b) => distance(a) - distance(b))) {
      if (signal.aborted) return;
      try {
        await layer(path);
      } catch (error) {
        if (!signal.aborted) warning(error);
      }
    }
    if (manifest.instances && !signal.aborted && prototypes.length) {
      try {
        const transforms = await asset(manifest.instances);
        signal.throwIfAborted();
        scenery = new Scenery(group, prototypes, transforms, low, options.renderer);
        changed();
      } catch (error) {
        if (!signal.aborted) warning(error);
      }
    }
    await Promise.all([hdri, irradiance, roadMaps, library.load(asset, signal, changed, warning)]);
    if (!signal.aborted) options.onProgress?.(1);
  }
  return {
    group,
    bake: library.bake,
    get environment() { return environment; },
    ready: loadDetails(),
    dispose,
    floodlights: manifest.floodlights.map(([x, y, z]) => ({ x, y, z })),
    tunnelLights: tunnels.positions,
    update({ camera, time, night, wetness, lights = 0 }) {
      if (signal.aborted) return;
      library.update(time, wetness, night);
      if (library.bake.probes) library.bake.probes.intensity = library.bake.strength.value;
      lenses.update(lights);
      scenery?.update(camera);
    },
  };
}
