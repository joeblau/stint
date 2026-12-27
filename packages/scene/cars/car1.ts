import { BufferAttribute, BufferGeometry } from 'three/webgpu';

/** Immutable SceneKit CAR1. Wheels and rear flap are already pivot-relative. */
export function parseCar1MeshBin(input: ArrayBuffer | Uint8Array) {
  const source =
    input instanceof Uint8Array ? new DataView(input.buffer, input.byteOffset, input.byteLength) : new DataView(input);
  if (source.byteLength < 4 || source.getUint32(0) !== 0x43415231) throw Error('Expected CAR1 magic');
  let offset = 4;
  function readPart() {
    if (offset + 8 > source.byteLength) throw Error('Incomplete CAR1 header');
    const count = source.getUint32(offset, true);
    const size = source.getUint32(offset + 4, true);
    offset += 8;
    if (count < 1 || count > 65536 || !size || size % 3 || offset + count * 48 + size * 2 > source.byteLength)
      throw Error('Invalid CAR1 dimensions');
    const geometry = new BufferGeometry();
    let start = offset;
    for (const [name, width] of [
      ['position', 3],
      ['normal', 3],
      ['uv', 2],
      ['color', 4],
    ] as const) {
      const values = new Float32Array(count * width);
      for (let i = 0; i < count; ++i)
        for (let k = 0; k < width; ++k) {
          const value = source.getFloat32(start + i * 48 + k * 4, true);
          if (!Number.isFinite(value)) throw Error('Corrupt CAR1 ' + name);
          values[i * width + k] = value;
        }
      geometry.setAttribute(name, new BufferAttribute(values, width));
      start += width * 4;
    }
    offset += count * 48;
    const indices = new Uint16Array(size);
    for (let i = 0; i < size; ++i, offset += 2) {
      indices[i] = source.getUint16(offset, true);
      if (indices[i] >= count) throw Error('Invalid CAR1 triangle index');
    }
    geometry.setIndex(new BufferAttribute(indices, 1));
    return geometry;
  }
  const parts = { body: readPart(), flap: readPart(), front: readPart(), rear: readPart() };
  if (offset !== source.byteLength) throw Error('Unexpected CAR1 trailing bytes');
  return parts;
}
