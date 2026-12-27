/**
 * Minimal, spec-compliant glTF 2.0 Binary (.glb) writer with zero external dependencies.
 * Coordinate convention: glTF 2.0 standard right-handed, Y-up, meters (+X East, +Y Up, +Z South).
 * Unreal Engine 5 Interchange imports standard glTF 2.0 directly and scales meters -> cm (x100).
 */

export interface PBRMaterialSpec {
  name: string;
  baseColorFactor: [number, number, number, number];
  metallicFactor: number;
  roughnessFactor: number;
  emissiveFactor?: [number, number, number];
  doubleSided?: boolean;
  alphaMode?: "OPAQUE" | "MASK" | "BLEND";
}

export interface MeshBuilderData {
  name: string;
  materialName: string;
  positions: number[]; // flat [x, y, z, ...]
  normals: number[]; // flat [nx, ny, nz, ...]
  uvs: number[]; // flat [u, v, ...]
  colors?: number[]; // optional flat [r, g, b, a, ...]
  indices: number[]; // triangle vertex indices
}

export class MeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly colors: number[] = [];
  readonly indices: number[] = [];
  private useColors = false;

  constructor(
    public readonly name: string,
    public readonly materialName: string
  ) {}

  addVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    rgba?: [number, number, number, number]
  ): number {
    const idx = this.positions.length / 3;
    this.positions.push(x, y, z);
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) this.normals.push(nx / len, ny / len, nz / len);
    else this.normals.push(0, 1, 0);
    this.uvs.push(u, v);
    if (rgba) {
      if (!this.useColors) {
        // Backfill earlier vertices with white if colors enabled partway through.
        for (let i = 0; i < idx; i++) this.colors.push(1, 1, 1, 1);
        this.useColors = true;
      }
      this.colors.push(rgba[0], rgba[1], rgba[2], rgba[3]);
    } else if (this.useColors) {
      this.colors.push(1, 1, 1, 1);
    }
    return idx;
  }

  addTriangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  /**
   * Adds a quad (v0, v1, v2, v3) as two triangles (v0, v1, v2) and (v0, v2, v3).
   * In glTF Y-up right-handed coordinates, counter-clockwise viewed from +Y faces +Y Up.
   */
  addQuad(a: number, b: number, c: number, d: number): void {
    this.indices.push(a, b, c, a, c, d);
  }

  /** Adds a quad with flat face normal computed automatically from (b-a) x (c-a). */
  addFlatQuad(
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    uv0: [number, number],
    uv1: [number, number],
    uv2: [number, number],
    uv3: [number, number],
    rgba?: [number, number, number, number]
  ): void {
    const ux = p1[0] - p0[0],
      uy = p1[1] - p0[1],
      uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0],
      vy = p2[1] - p0[1],
      vz = p2[2] - p0[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const i0 = this.addVertex(p0[0], p0[1], p0[2], nx, ny, nz, uv0[0], uv0[1], rgba);
    const i1 = this.addVertex(p1[0], p1[1], p1[2], nx, ny, nz, uv1[0], uv1[1], rgba);
    const i2 = this.addVertex(p2[0], p2[1], p2[2], nx, ny, nz, uv2[0], uv2[1], rgba);
    const i3 = this.addVertex(p3[0], p3[1], p3[2], nx, ny, nz, uv3[0], uv3[1], rgba);
    this.addQuad(i0, i1, i2, i3);
  }

  /** Adds an axis-aligned or oriented box with outward normals. */
  addBox(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    yawRad = 0,
    rgba?: [number, number, number, number]
  ): void {
    const hx = sx * 0.5,
      hy = sy * 0.5,
      hz = sz * 0.5;
    const cos = Math.cos(yawRad),
      sin = Math.sin(yawRad);
    const xform = (lx: number, ly: number, lz: number): [number, number, number] => [
      cx + lx * cos - lz * sin,
      cy + ly,
      cz + lx * sin + lz * cos,
    ];
    // 8 corners
    const b0 = xform(-hx, -hy, -hz);
    const b1 = xform(hx, -hy, -hz);
    const b2 = xform(hx, -hy, hz);
    const b3 = xform(-hx, -hy, hz);
    const t0 = xform(-hx, hy, -hz);
    const t1 = xform(hx, hy, -hz);
    const t2 = xform(hx, hy, hz);
    const t3 = xform(-hx, hy, hz);
    const u0: [number, number] = [0, 0],
      u1: [number, number] = [1, 0],
      u2: [number, number] = [1, 1],
      u3: [number, number] = [0, 1];
    // Top (+Y): t0(-x,-z), t3(-x,+z), t2(+x,+z), t1(+x,-z) -> (0,0,+z) x (+x,0,0) = +Y
    this.addFlatQuad(t0, t3, t2, t1, u0, u3, u2, u1, rgba);
    // Bottom (-Y)
    this.addFlatQuad(b0, b1, b2, b3, u0, u1, u2, u3, rgba);
    // South (+Z)
    this.addFlatQuad(b3, b2, t2, t3, u0, u1, u2, u3, rgba);
    // North (-Z)
    this.addFlatQuad(b1, b0, t0, t1, u0, u1, u2, u3, rgba);
    // East (+X)
    this.addFlatQuad(b2, b1, t1, t2, u0, u1, u2, u3, rgba);
    // West (-X)
    this.addFlatQuad(b0, b3, t3, t0, u0, u1, u2, u3, rgba);
  }

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  get triangleCount(): number {
    return this.indices.length / 3;
  }

  toData(): MeshBuilderData {
    return {
      name: this.name,
      materialName: this.materialName,
      positions: this.positions,
      normals: this.normals,
      uvs: this.uvs,
      colors: this.useColors ? this.colors : undefined,
      indices: this.indices,
    };
  }
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function encodeGLB(meshes: MeshBuilderData[], materials: PBRMaterialSpec[], generator = "Stint UE5 Track Baker"): Uint8Array {
  const activeMeshes = meshes.filter((m) => m.positions.length >= 9 && m.indices.length >= 3);
  const materialIndexByName = new Map<string, number>();
  const gltfMaterials = materials.map((m, idx) => {
    materialIndexByName.set(m.name, idx);
    const mat: Record<string, unknown> = {
      name: m.name,
      pbrMetallicRoughness: {
        baseColorFactor: m.baseColorFactor,
        metallicFactor: m.metallicFactor,
        roughnessFactor: m.roughnessFactor,
      },
      doubleSided: m.doubleSided ?? false,
    };
    if (m.emissiveFactor) mat.emissiveFactor = m.emissiveFactor;
    if (m.alphaMode && m.alphaMode !== "OPAQUE") mat.alphaMode = m.alphaMode;
    return mat;
  });

  const binChunks: Uint8Array[] = [];
  let binOffset = 0;

  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const gltfMeshes: Record<string, unknown>[] = [];
  const gltfNodes: Record<string, unknown>[] = [];

  const appendTyped = (bytes: Uint8Array, target: number): number => {
    const padded = align4(bytes.byteLength);
    const chunk = new Uint8Array(padded);
    chunk.set(bytes);
    const bvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binOffset,
      byteLength: bytes.byteLength,
      target,
    });
    binChunks.push(chunk);
    binOffset += padded;
    return bvIdx;
  };

  for (const mesh of activeMeshes) {
    const posArr = new Float32Array(mesh.positions);
    const normArr = new Float32Array(mesh.normals);
    const uvArr = new Float32Array(mesh.uvs);
    const idxArr = new Uint32Array(mesh.indices);

    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let i = 0; i < posArr.length; i += 3) {
      const x = posArr[i],
        y = posArr[i + 1],
        z = posArr[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new Error(`Non-finite vertex in mesh ${mesh.name}`);
      }
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }

    const ARRAY_BUFFER = 34962;
    const ELEMENT_ARRAY_BUFFER = 34963;
    const FLOAT = 5126;
    const UNSIGNED_INT = 5125;

    const posBV = appendTyped(new Uint8Array(posArr.buffer), ARRAY_BUFFER);
    const posAcc = accessors.length;
    accessors.push({
      bufferView: posBV,
      componentType: FLOAT,
      count: posArr.length / 3,
      type: "VEC3",
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });

    const normBV = appendTyped(new Uint8Array(normArr.buffer), ARRAY_BUFFER);
    const normAcc = accessors.length;
    accessors.push({
      bufferView: normBV,
      componentType: FLOAT,
      count: normArr.length / 3,
      type: "VEC3",
    });

    const uvBV = appendTyped(new Uint8Array(uvArr.buffer), ARRAY_BUFFER);
    const uvAcc = accessors.length;
    accessors.push({
      bufferView: uvBV,
      componentType: FLOAT,
      count: uvArr.length / 2,
      type: "VEC2",
    });

    const attributes: Record<string, number> = {
      POSITION: posAcc,
      NORMAL: normAcc,
      TEXCOORD_0: uvAcc,
    };

    if (mesh.colors && mesh.colors.length === (posArr.length / 3) * 4) {
      const colArr = new Float32Array(mesh.colors);
      const colBV = appendTyped(new Uint8Array(colArr.buffer), ARRAY_BUFFER);
      const colAcc = accessors.length;
      accessors.push({
        bufferView: colBV,
        componentType: FLOAT,
        count: colArr.length / 4,
        type: "VEC4",
      });
      attributes.COLOR_0 = colAcc;
    }

    const idxBV = appendTyped(new Uint8Array(idxArr.buffer), ELEMENT_ARRAY_BUFFER);
    const idxAcc = accessors.length;
    accessors.push({
      bufferView: idxBV,
      componentType: UNSIGNED_INT,
      count: idxArr.length,
      type: "SCALAR",
    });

    const matIdx = materialIndexByName.get(mesh.materialName);
    const primitive: Record<string, unknown> = {
      attributes,
      indices: idxAcc,
      mode: 4, // TRIANGLES
    };
    if (matIdx !== undefined) primitive.material = matIdx;

    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({ name: mesh.name, primitives: [primitive] });
    gltfNodes.push({ name: mesh.name, mesh: meshIdx });
  }

  const gltfJson = {
    asset: { version: "2.0", generator },
    scene: 0,
    scenes: [{ name: "StintCircuit", nodes: gltfNodes.map((_, i) => i) }],
    nodes: gltfNodes,
    meshes: gltfMeshes,
    materials: gltfMaterials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binOffset }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPaddedLen = align4(jsonRaw.byteLength);
  const jsonChunk = new Uint8Array(jsonPaddedLen);
  jsonChunk.set(jsonRaw);
  jsonChunk.fill(0x20, jsonRaw.byteLength); // glTF JSON chunk pads with spaces

  const totalLength = 12 + 8 + jsonPaddedLen + 8 + binOffset;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  // GLB Header
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true); // version 2
  view.setUint32(8, totalLength, true);

  // JSON Chunk
  view.setUint32(12, jsonPaddedLen, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.set(jsonChunk, 20);

  // BIN Chunk
  const binHeaderOffset = 20 + jsonPaddedLen;
  view.setUint32(binHeaderOffset, binOffset, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true); // 'BIN\0'
  let writePos = binHeaderOffset + 8;
  for (const chunk of binChunks) {
    out.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  return out;
}

export interface GLBInspection {
  version: number;
  totalBytes: number;
  json: {
    asset: { version: string; generator?: string };
    nodes: Array<{ name: string; mesh: number }>;
    meshes: Array<{ name: string; primitives: Array<{ attributes: Record<string, number>; indices: number; material?: number }> }>;
    materials: Array<{ name: string }>;
    accessors: Array<{ count: number; type: string; min?: number[]; max?: number[] }>;
    buffers: Array<{ byteLength: number }>;
  };
  binBytes: number;
}

export function inspectGLB(bytes: Uint8Array): GLBInspection {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x46546c67) throw new Error("Invalid GLB magic header");
  const version = view.getUint32(4, true);
  const totalBytes = view.getUint32(8, true);
  if (totalBytes !== bytes.byteLength) throw new Error(`GLB length mismatch: header=${totalBytes} actual=${bytes.byteLength}`);
  const jsonLen = view.getUint32(12, true);
  const jsonType = view.getUint32(16, true);
  if (jsonType !== 0x4e4f534a) throw new Error("Missing JSON chunk");
  const jsonText = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
  const binOff = 20 + jsonLen;
  const binBytes = view.getUint32(binOff, true);
  const binType = view.getUint32(binOff + 4, true);
  if (binType !== 0x004e4942) throw new Error("Missing BIN chunk");
  return { version, totalBytes, json: JSON.parse(jsonText), binBytes };
}
