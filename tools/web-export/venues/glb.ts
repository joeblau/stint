/**
 * Native venue bakes are flat, indexed world-space GLBs. Keep positions and
 * long ribbon UVs as Float32. Compress the separate streams with meshopt and
 * store material names and image references so the track can open first.
 */
import { readFileSync } from 'node:fs';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { surfaceFor, type VenueMaps } from '../../../packages/scene/terrain/schema';

export interface Material {
  name: string;
  color: number[];
  roughness: number;
  metalness: number;
  alphaTest?: number;
  maps?: VenueMaps;
}

export interface Part {
  name: string;
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  uv: Float32Array;
  colors?: Float32Array;
  material: Material;
  /** Name of an instanced prototype, not placed in the world by itself. */
  prototype?: string;
}

interface Primitive {
  attributes: Record<string, number>;
  indices: number;
  material: number;
}

interface SourceMaterial {
  name: string;
  alphaCutoff?: number;
  alphaMode?: string;
  normalTexture?: { index: number };
  pbrMetallicRoughness: {
    baseColorFactor: number[];
    baseColorTexture?: { index: number };
    metallicRoughnessTexture?: { index: number };
    roughnessFactor: number;
    metallicFactor: number;
  };
}

interface Glb {
  meshes: { name: string; primitives: Primitive[] }[];
  nodes: { matrix?: number[]; translation?: number[]; scale?: number[]; rotation?: number[] }[];
  accessors: { bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }[];
  bufferViews: { byteOffset: number; byteLength: number; byteStride?: number }[];
  materials: SourceMaterial[];
  textures: { source: number }[];
  images: { name: string; bufferView: number; mimeType: string }[];
}

const GLB = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const EXT = 'EXT_meshopt_compression';

export class Source {
  readonly doc: Glb;
  readonly meshes: Map<string, Primitive[]>;
  private readonly binary: Buffer;

  constructor(file: string) {
    const blob = readFileSync(file);
    const headerEnd = 20 + blob.readUInt32LE(12);
    if (
      blob.readUInt32LE(0) !== GLB ||
      blob.readUInt32LE(4) !== 2 ||
      blob.readUInt32LE(8) !== blob.length ||
      blob.readUInt32LE(16) !== JSON_CHUNK ||
      blob.readUInt32LE(headerEnd + 4) !== BIN_CHUNK
    )
      throw Error('Invalid GLB ' + file);
    this.doc = JSON.parse(blob.toString('utf8', 20, headerEnd));
    if (this.doc.nodes.some(n => n.matrix || n.rotation || n.translation || n.scale)) {
      throw Error('Expected world-space coordinates in ' + file);
    }
    this.meshes = new Map(this.doc.meshes.map(m => [m.name, m.primitives]));
    this.binary = blob.subarray(headerEnd + 8);
  }

  private stream(i: number, type: string, component = 5126) {
    const a = this.doc.accessors[i],
      view = this.doc.bufferViews[a.bufferView];
    if (a.type !== type || a.componentType !== component || view.byteStride) {
      throw Error('Unexpected native accessor ' + i);
    }
    const offset = (view.byteOffset || 0) + (a.byteOffset || 0);
    const count = a.count * ({ VEC2: 2, VEC3: 3, VEC4: 4 }[type] ?? 1);
    if (offset + count * 4 > this.binary.byteLength) throw Error('Accessor outside GLB');
    return { buffer: this.binary.buffer, offset: this.binary.byteOffset + offset, count };
  }

  private floats(i: number, type: string) {
    const { buffer, offset, count } = this.stream(i, type);
    return new Float32Array(buffer, offset, count);
  }

  image(i: number) {
    const img = this.doc.images[this.doc.textures[i].source];
    const { byteOffset = 0, byteLength } = this.doc.bufferViews[img.bufferView];
    if (!['image/jpeg', 'image/png'].includes(img.mimeType)) throw Error('Bad venue texture ' + img.name);
    return {
      name: img.name,
      ext: img.mimeType === 'image/jpeg' ? 'jpg' : 'png',
      bytes: this.binary.subarray(byteOffset, byteOffset + byteLength),
    };
  }

  private colorStream(i: number) {
    if (this.doc.accessors[i].type === 'VEC4') return this.floats(i, 'VEC4');
    const rgb = this.floats(i, 'VEC3');
    return Float32Array.from({ length: rgb.length / 3 * 4 }, (_, k) =>
      k % 4 === 3 ? 1 : rgb[Math.floor(k / 4) * 3 + k % 4]);
  }

  parts(name: string, library: Source, maps: (m: SourceMaterial) => VenueMaps = () => ({})): Part[] {
    const layers = this.meshes.get(name),
      refs = library.meshes.get(name);
    if (!layers || !refs || layers.length !== refs.length) throw Error('Unmatched venue layer ' + name);
    return layers.map((p, i) => {
      const src = library.doc.materials[refs[i].material];
      const mat = src.pbrMetallicRoughness;
      const { buffer, offset, count } = this.stream(p.indices, 'SCALAR', 5125);
      return {
        name,
        indices: new Uint32Array(buffer, offset, count),
        positions: this.floats(p.attributes.POSITION, 'VEC3'),
        normals: this.floats(p.attributes.NORMAL, 'VEC3'),
        uv: this.floats(p.attributes.TEXCOORD_0, 'VEC2'),
        colors: p.attributes.COLOR_0 === undefined ? undefined : this.colorStream(p.attributes.COLOR_0),
        material: {
          name: src.name,
          color: mat.baseColorFactor.slice(0, 3),
          roughness: mat.roughnessFactor,
          metalness: mat.metallicFactor,
          alphaTest: src.alphaMode === 'MASK' ? (src.alphaCutoff ?? 0.5) : undefined,
          maps: maps(src),
        },
      };
    });
  }
}

function aligned(n: number) {
  return (n + 3) & ~3;
}

export function pack(parts: Part[], { terrain = true } = {}): Buffer {
  const blocks: Uint8Array[] = [];
  const views: object[] = [],
    accessors: object[] = [],
    meshes: object[] = [],
    nodes: object[] = [];
  const materials: object[] = [];
  const matIndex = new Map<string, number>();
  let packed = 0,
    decoded = 0;

  function attribute(
    data: Uint8Array | Float32Array | Uint32Array,
    count: number,
    type: 'VEC2' | 'VEC3' | 'VEC4' | 'SCALAR',
    componentType: number,
    extra: object = {},
  ) {
    const mode = type === 'SCALAR' ? 'INDICES' : 'ATTRIBUTES';
    const byteStride = data.byteLength / count;
    const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const bytes = MeshoptEncoder.encodeGltfBuffer(raw, count, byteStride, mode);
    const view =
      views.push({
        buffer: 1,
        byteOffset: decoded,
        byteLength: data.byteLength,
        byteStride: type === 'SCALAR' ? undefined : byteStride,
        target: type === 'SCALAR' ? 34963 : 34962,
        extensions: { [EXT]: { buffer: 0, byteOffset: packed, byteLength: bytes.length, byteStride, count, mode } },
      }) - 1;
    blocks.push(bytes);
    packed += aligned(bytes.length);
    decoded += data.byteLength;
    return accessors.push({ bufferView: view, componentType, count, type, ...extra }) - 1;
  }

  for (const part of parts) {
    const { name, positions, normals, uv, indices, colors, material } = part;
    const count = positions.length / 3;
    if (
      !count ||
      !Number.isInteger(count) ||
      !indices.length ||
      indices.length % 3 ||
      normals.length !== 3 * count ||
      uv.length !== 2 * count ||
      (colors && colors.length !== 4 * count)
    ) {
      throw Error('Malformed geometry ' + name);
    }
    const min = [Infinity, Infinity, Infinity],
      max = [-Infinity, -Infinity, -Infinity];
    const normalBytes = new Uint8Array(count * 4);
    for (let v = 0; v < count; v++) {
      for (let axis = 0; axis < 3; axis++) {
        const i = 3 * v + axis;
        min[axis] = Math.min(min[axis], positions[i]);
        max[axis] = Math.max(max[axis], positions[i]);
        normalBytes[4 * v + axis] = Math.round(127 * Math.min(1, Math.max(-1, normals[i])));
      }
    }
    if (!min.every(Number.isFinite) || !max.every(Number.isFinite) || indices.some(i => i >= count)) {
      throw Error('Invalid vertices or indices in ' + name);
    }
    const attributes: Record<string, number> = {
      POSITION: attribute(positions, count, 'VEC3', 5126, { min, max }),
      NORMAL: attribute(normalBytes, count, 'VEC3', 5120, { normalized: true }),
      TEXCOORD_0: attribute(uv, count, 'VEC2', 5126),
    };
    if (colors && colors.some(c => c !== 1)) {
      const tint = Uint8Array.from(colors, c => Math.round(255 * Math.min(1, Math.max(0, c))));
      attributes.COLOR_0 = attribute(tint, count, 'VEC4', 5121, { normalized: true });
    }
    const key = JSON.stringify(material);
    if (!matIndex.has(key)) {
      matIndex.set(
        key,
        materials.push({
          name: material.name,
          doubleSided: true,
          pbrMetallicRoughness: {
            baseColorFactor: [...material.color, 1],
            metallicFactor: material.metalness,
            roughnessFactor: material.roughness,
          },
          alphaMode: material.alphaTest ? 'MASK' : undefined,
          alphaCutoff: material.alphaTest,
          extras: terrain || material.maps ? { maps: material.maps ?? {} } : undefined,
        }) - 1,
      );
    }
    const primitive = {
      attributes,
      indices: attribute(indices, indices.length, 'SCALAR', 5125),
      material: matIndex.get(key),
    };
    const mesh = meshes.push({ name, primitives: [primitive] }) - 1;
    nodes.push({
      name,
      mesh,
      extras: terrain ? { layer: name, surface: surfaceFor(name), prototypeKey: part.prototype } : undefined,
    });
  }
  const ext = [EXT, 'KHR_mesh_quantization'];
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0', generator: 'Stint' },
      extensionsRequired: ext,
      extensionsUsed: ext,
      scene: 0,
      scenes: [{ nodes: nodes.map((_, i) => i) }],
      nodes,
      meshes,
      materials,
      accessors,
      buffers: [{ byteLength: packed }, { byteLength: decoded, extensions: { [EXT]: { fallback: true } } }],
      bufferViews: views,
    }),
  );
  const off = 20 + aligned(json.length);
  const glb = Buffer.alloc(off + 8 + packed);
  glb.writeUInt32LE(GLB, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(aligned(json.length), 12);
  glb.writeUInt32LE(JSON_CHUNK, 16);
  glb.set(new Uint8Array(json.buffer, json.byteOffset, json.byteLength), 20);
  glb.fill(32, 20 + json.length, off);
  glb.writeUInt32LE(packed, off);
  glb.writeUInt32LE(BIN_CHUNK, off + 4);
  let cursor = off + 8;
  for (const bytes of blocks) {
    glb.set(bytes, cursor);
    cursor += aligned(bytes.length);
  }
  return glb;
}
