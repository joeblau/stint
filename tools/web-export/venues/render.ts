/** Test-only browser harness for the actual WebGPU and WebGL2 terrain paths. */
import {
  AmbientLight, DirectionalLight, Group, InstancedMesh, Mesh, PerspectiveCamera, Scene, WebGPURenderer,
} from 'three/webgpu';
import type { Track } from '@stint/replay-core/types';
import { loadTerrain } from '../../../packages/scene/terrain';
import { Scenery } from '../../../packages/scene/terrain/instances';
import type { VenueManifest } from '../../../packages/scene/terrain/schema';

const gl = location.search === '?webgl2';
const renderer = new WebGPURenderer({ forceWebGL: gl, antialias: true });
document.body.appendChild(renderer.domElement);
renderer.setSize(360, 220);
await renderer.init();
const scene = new Scene(), camera = new PerspectiveCamera(70, 360 / 220, .5, 3500);
scene.add(new AmbientLight(0xffffff, 1.5), new DirectionalLight(0xffffff, 1.3));

// Render an empty scene first so the renderer's own output quad is the baseline.
renderer.render(scene, camera);
const baseline = { ...renderer.info.memory };

async function verifyCounts(group: Group, id: string) {
  const manifest: VenueManifest = await (await fetch('/venues/' + id + '/manifest.json')).json();
  const rows = await (await fetch('/' + manifest.instances)).arrayBuffer();
  const gpuMeshes = group.children.filter((m): m is InstancedMesh =>
    m instanceof InstancedMesh && !!m.geometry.indirect);
  if (!gpuMeshes.some(m => m.name.endsWith('Near'))) throw Error('Missing GPU forest batches');
  const cpu = new Group();
  const prototypes = gpuMeshes.map(mesh => {
    const prototype = new Mesh(mesh.geometry, mesh.material);
    prototype.userData.prototypeKey = mesh.name;
    return prototype;
  });
  const reference = new Scenery(cpu, prototypes, rows, false);
  reference.update(camera);
  try {
    let total = 0;
    for (const [i, mesh] of gpuMeshes.entries()) {
      const geometry = mesh.geometry;
      const expected = (cpu.children[i] as InstancedMesh).count;
      const commands = new Uint32Array(await renderer.getArrayBufferAsync(geometry.indirect!));
      const actual = commands[Number(geometry.indirectOffset) / 4 + 1];
      if (expected !== actual) throw Error(mesh.name + ' GPU count ' + actual + ' differs from CPU ' + expected);
      total += actual;
    }
    if (!total) throw Error('No visible scenery');
  } finally {
    reference.dispose();
    for (const mesh of cpu.children) (mesh as InstancedMesh).dispose();
  }
}

async function verifyVenue(id: string) {
  if (!gl && !('isWebGPUBackend' in renderer.backend)) throw Error('No native WebGPU backend');
  const track: Track = await (await fetch('/tracks/' + id + '.json')).json();
  const p = track.points[0], q = track.points[20];
  camera.position.set(p.x, p.y + 4, p.z);
  camera.lookAt(q.x, q.y, q.z);
  const warnings: string[] = [];
  const terrain = await loadTerrain(track, {
    renderer, camera, baseUrl: location.origin, onWarning: e => warnings.push(String(e)),
  });
  try {
    scene.add(terrain.group);
    renderer.render(scene, camera);
    await terrain.ready;
    if (warnings.length) throw Error(warnings.join(', '));
    for (let i = 0; i < 3; i++) {
      terrain.update({ camera, time: i, night: i / 2, wetness: .8, lights: 3 });
      renderer.render(scene, camera);
      if (!gl && id === 'spafrancorchamps') await verifyCounts(terrain.group, id);
      camera.position.y += 6;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    const textures = [...renderer.info.resources].filter(t => t.type === 'textures' && t.name.endsWith('.ktx2'));
    if (!textures.length) throw Error('No compressed terrain textures reached the GPU');
    return textures.map(({ name, size }) => ({ name, size }));
  } finally {
    terrain.dispose();
    renderer.render(scene, camera);
    const { geometries, storageAttributes, indirectStorageAttributes } = renderer.info.memory;
    if (geometries > baseline.geometries || storageAttributes > baseline.storageAttributes ||
        indirectStorageAttributes > baseline.indirectStorageAttributes ||
        [...renderer.info.resources].some(t => t.name.endsWith('.ktx2'))) {
      throw Error('Terrain resources retained after disposal: ' + JSON.stringify(renderer.info.memory));
    }
  }
}

Object.assign(window, { verifyVenue });
