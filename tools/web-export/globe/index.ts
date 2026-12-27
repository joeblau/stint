// Rebuild the tracked calendar assets with `bun tools/web-export/globe/index.ts`.
// Use --fetch to restore the unmodified, attributed Earth maps from source.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MeshoptSimplifier } from 'meshoptimizer';
import { BufferAttribute, BufferGeometry } from 'three';
import { encodeGLB, inspectGLB } from '../../../telemetry/src/gltf-writer';

const root = resolve(import.meta.dir, '../../..');
const source = resolve(root, 'apple/Stint/Resources/Plane');
const dest = resolve(root, 'workers/public/data/globe');
await mkdir(dest, { recursive: true });

const textures = {
  '2k_earth_daymap.jpg': '767ee1dc6eb3802699bfccf6f264880f8acd0b80de3191cd24984fe279b07b7c',
  '2k_earth_nightmap.jpg': 'c16fd1bc096ab91a5c5265c6ff9847c43f489f2e2ee790ccdbcbd03251cf3a5a',
  '2k_earth_clouds.jpg': 'fffd7f68d41b37274822150e54a6ef605af1d3ec35624d9f628c3b896bfa42ed',
};
for (const [file, digest] of Object.entries(textures)) {
  const path = resolve(dest, file);
  const restore = process.argv.includes('--fetch');
  const bytes = restore
    ? new Uint8Array(await (await fetch('https://www.solarsystemscope.com/textures/download/' + file)).arrayBuffer())
    : new Uint8Array(await Bun.file(path).arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('Unexpected Earth map content in ' + file);
  }
  if (restore) await writeFile(path, bytes);
}

const obj = await readFile(resolve(source, 'g650.obj'), 'utf8');
const vertices: number[] = [], faces: number[] = [];
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) vertices.push(...line.slice(2).trim().split(/\s+/).map(Number));
  if (line.startsWith('f ')) {
    const face = line.slice(2).trim().split(/\s+/).map(index => Number(index) - 1);
    if (face.length !== 3 || face.some(v => !Number.isInteger(v) || v < 0 || v >= vertices.length / 3)) {
      throw new Error('Expecting a triangulated, indexed jet model');
    }
    faces.push(...face);
  }
}
await MeshoptSimplifier.ready;
const xyz = Float32Array.from(vertices);
const [indices, error] = MeshoptSimplifier.simplify(
  Uint32Array.from(faces), xyz, 3, 3400 * 3, .005, ['Permissive', 'Prune'],
);
const [remap, count] = MeshoptSimplifier.compactMesh(indices);
const positions = new Float32Array(count * 3);
remap.forEach((out, i) => {
  if (out < count) positions.set(xyz.subarray(i * 3, i * 3 + 3), out * 3);
});
const plane = new BufferGeometry();
plane.setAttribute('position', new BufferAttribute(positions, 3));
plane.setIndex(new BufferAttribute(indices, 1));
plane.computeVertexNormals();

const file = encodeGLB([{
  name: 'G650ER', materialName: 'Pearl',
  positions: Array.from(positions),
  normals: Array.from(plane.getAttribute('normal').array),
  uvs: new Array(count * 2).fill(0), indices: Array.from(indices),
}], [{
  name: 'Pearl', baseColorFactor: [.91, .938, 1, 1],
  metallicFactor: .15, roughnessFactor: .33, doubleSided: true,
}], 'Stint calendar · Luca Martina (CC BY 4.0)');
inspectGLB(file);
await writeFile(resolve(dest, 'g650.glb'), file);
console.log(`Calendar jet: ${faces.length / 3} → ${indices.length / 3} triangles, ${file.length} bytes, max relative error ${error.toFixed(5)}`);
