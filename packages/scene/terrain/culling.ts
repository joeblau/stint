import {
  Frustum, IndirectStorageBufferAttribute, InstancedMesh, StorageBufferAttribute,
  StorageInstancedBufferAttribute, Vector3, Vector4, type ComputeNode,
} from 'three/webgpu';
import { Fn, If, atomicAdd, atomicStore, dot, instanceIndex, storage, uint, uniform, vec4 } from 'three/tsl';

/** A spherical bound around each anchor conservatively includes the full
 * prototype at the largest scale used by this SL01 batch. */
export function inView(x: number, y: number, z: number, eye: Vector3, radius: number, extent: number, frustum: Frustum) {
  const dx = x - eye.x, dz = z - eye.z;
  if (dx * dx + dz * dz > radius * radius) return false;
  for (const { normal, constant } of frustum.planes) {
    if (normal.x * x + normal.y * y + normal.z * z + constant < -extent) return false;
  }
  return true;
}

/** Native indexed-indirect draws allow compaction without GPU readback.
 * Store full transforms in the mesh's shared instance matrix buffer so the
 * render, shadow and normal passes all use the same compacted transforms. */
export class SceneryCull {
  readonly passes: ComputeNode[];
  private readonly eye = uniform(new Vector3());
  private readonly planes = Array.from({ length: 6 }, () => uniform(new Vector4()));
  private readonly source;
  private readonly output;
  private readonly commands;

  constructor(meshes: InstancedMesh[], matrices: Float32Array, radius: number, extent: number) {
    const count = matrices.length / 16;
    this.source = new StorageBufferAttribute(matrices, 16);
    this.output = new StorageInstancedBufferAttribute(count, 16);
    // One five-word indexed draw per submesh. All share one visibility list.
    const draws = new Uint32Array(meshes.length * 5);
    this.commands = new IndirectStorageBufferAttribute(draws, 1);
    meshes.forEach((mesh, i) => {
      draws[i * 5] = mesh.geometry.index!.count;
      mesh.geometry.setIndirect(this.commands, i * 20);
      mesh.instanceMatrix = this.output;
      mesh.count = count;
    });
    const commands = storage(this.commands, 'uint').toAtomic();
    const source = storage(this.source, 'mat4').toReadOnly();
    const output = storage(this.output, 'mat4');
    const reset = Fn(() => {
      for (let i = 0; i < meshes.length; i++) atomicStore(commands.element(i * 5 + 1), uint(0));
    })().compute(1);
    const compact = Fn(() => {
      const transform = source.element(instanceIndex);
      const position = transform.mul(vec4(0, 0, 0, 1)).xyz;
      const diff = position.xz.sub(this.eye.xz);
      let visible = dot(diff, diff).lessThanEqual(radius * radius);
      for (const plane of this.planes) {
        visible = visible.and(dot(vec4(position, 1), plane).greaterThanEqual(-extent));
      }
      If(visible, () => {
        const index = atomicAdd(commands.element(1), uint(1)).toVar();
        for (let i = 1; i < meshes.length; i++) atomicAdd(commands.element(i * 5 + 1), uint(1));
        output.element(index).assign(transform);
      });
    })().compute(count);
    this.passes = [reset, compact];
  }

  update(eye: Vector3, frustum: Frustum) {
    this.eye.value.copy(eye);
    frustum.planes.forEach(({ normal, constant }, i) => {
      this.planes[i].value.set(normal.x, normal.y, normal.z, constant);
    });
  }

  dispose() {
    this.passes.forEach(pass => pass.dispose());
    this.source.dispose();
    this.commands.dispose();
    this.output.dispose();
  }
}
