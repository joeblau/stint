import {
  Camera,
  CircleGeometry,
  Color,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshPhysicalNodeMaterial,
  Quaternion,
  Vector3,
  Frustum,
  type WebGPURenderer,
} from 'three/webgpu';
import { instanceColor } from 'three/tsl';
import { SceneryCull, inView } from './culling';
import { capabilitiesOf } from '../core/capabilities';

/** The native film bake stores spatial anchors in local meters. The 8 floats
 * are xyz, yaw in degrees, two horizontal scales, height scale, pitch. */
function readInstances(data: ArrayBuffer) {
  const rows = new Map<string, Float32Array>();
  const view = new DataView(data);
  if (view.getUint32(0) !== 0x534c3031) throw Error('Unknown scenery layout');
  const decoder = new TextDecoder();
  for (let i = 4; i < data.byteLength; ) {
    const name = decoder.decode(new Uint8Array(data, i, 16)).replace(/\0.*$/, '');
    const count = view.getUint32(i + 16, true);
    if (!count || count > 100000 || rows.has(name)) throw Error('Invalid scene instances');
    i += 20;
    const values = new Float32Array(data, i, count * 8);
    if (!values.every(Number.isFinite)) throw Error('Invalid instance transform');
    rows.set(name, values);
    i += count * 32;
  }
  return rows;
}

interface Batch {
  meshes: InstancedMesh[];
  matrices: Float32Array;
  radius: number;
  extent: number;
  gpu?: SceneryCull;
}

export class Scenery {
  private readonly last = new Vector3(Infinity, Infinity, Infinity);
  private readonly facing = new Quaternion();
  private readonly projection = new Matrix4().identity();
  private readonly frustum = new Frustum();
  private readonly clip = new Matrix4();
  private readonly batches: Batch[] = [];

  constructor(group: Group, prototypes: Mesh[], data: ArrayBuffer, low: boolean, private renderer?: WebGPURenderer) {
    const instances = readInstances(data);
    const matrix = new Matrix4(),
      rotation = new Quaternion(),
      pitch = new Quaternion();
    const up = new Vector3(0, 1, 0),
      z = new Vector3(0, 0, 1),
      scale = new Vector3(),
      position = new Vector3();
    for (const [name, rows] of instances) {
      const far = name.endsWith('Far'),
        tree = far || name.endsWith('Near');
      const fixed = name === 'Floodlight' || name === 'Palm';
      const stride = low && far ? 2 : 1;
      if (low && name === 'Tuft') continue;
      const count = Math.ceil(rows.length / (8 * stride));
      const matrices = new Float32Array(count * 16);
      const spectator = name.startsWith('Spectator');
      let maxScale = 0;
      for (let i = 0; i < count; i++) {
        const j = 8 * i * stride;
        position.fromArray(rows, j);
        scale.set(rows[j + 4], rows[j + 6], rows[j + 5]);
        maxScale = Math.max(maxScale, scale.x, scale.y, scale.z);
        rotation.setFromAxisAngle(up, (-rows[j + 3] * Math.PI) / 180);
        rotation.multiply(pitch.setFromAxisAngle(z, (rows[j + 7] * Math.PI) / 180));
        matrix.compose(position, rotation, scale);
        matrix.toArray(matrices, 16 * i);
      }
      const meshes = prototypes
        .filter(p => p.userData.prototypeKey === name)
        .map(p => {
          const mesh = new InstancedMesh(p.geometry, p.material, count);
          mesh.name = name;
          mesh.castShadow = !spectator && !far && name !== 'Tuft' && (!low || !tree);
          mesh.receiveShadow = !far;
          // We compact the visible radius ourselves so moving between camera
          // cuts never leaves an obsolete bounding sphere in Three's culler.
          mesh.frustumCulled = false;
          mesh.count = 0;
          mesh.instanceMatrix.setUsage(DynamicDrawUsage);
          group.add(mesh);
          return mesh;
        });
      if (!meshes.length) continue;
      const range = fixed ? 640 : far ? 485 : name === 'Tuft' ? 14 : name === 'Lamp' ? 90 : 185;
      const radius = spectator ? (low ? 58 : 110) : range * (low ? .7 : 1);
      const extent = maxScale * Math.max(...meshes.map(({ geometry }) => {
        geometry.computeBoundingSphere();
        return geometry.boundingSphere!.center.length() + geometry.boundingSphere!.radius;
      }));
      const gpu = renderer && capabilitiesOf(renderer).compute
        ? new SceneryCull(meshes, matrices, radius, extent) : undefined;
      this.batches.push({ meshes, matrices, radius, extent, gpu });
    }
  }

  update(camera: Camera) {
    const eye = camera.position;
    if (eye.distanceToSquared(this.last) < 25 && Math.abs(camera.quaternion.dot(this.facing)) > .999 &&
        this.projection.equals(camera.projectionMatrix)) return;
    this.facing.copy(camera.quaternion);
    this.projection.copy(camera.projectionMatrix);
    camera.updateMatrixWorld();
    this.clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.clip, camera.coordinateSystem, camera.reversedDepth);
    this.last.copy(eye);
    const passes = [];
    for (const batch of this.batches) {
      if (batch.gpu) {
        batch.gpu.update(eye, this.frustum);
        passes.push(...batch.gpu.passes);
        continue;
      }
      let count = 0;
      const values = batch.matrices;
      for (let i = 0; i < values.length; i += 16) {
        if (!inView(values[i+12], values[i+13], values[i+14], eye, batch.radius, batch.extent, this.frustum)) continue;
        for (const mesh of batch.meshes) {
          const dest = mesh.instanceMatrix.array;
          for (let k = 0; k < 16; k++) dest[count * 16 + k] = values[i + k];
        }
        count++;
      }
      for (const mesh of batch.meshes) {
        mesh.count = count;
        mesh.instanceMatrix.clearUpdateRanges();
        if (count) {
          mesh.instanceMatrix.addUpdateRange(0, count * 16);
          mesh.instanceMatrix.needsUpdate = true;
        }
      }
    }
    if (passes.length) this.renderer!.compute(passes);
  }

  dispose() {
    for (const batch of this.batches) batch.gpu?.dispose();
    this.batches.length = 0;
  }
}

/** The native gantry survey includes both the standard two rows and Spa's
 * 40-lens layout. Sort by lateral position to illuminate columns as a group. */
export function signals(group: Group, data: number[][]) {
  const geometry = new CircleGeometry(1, 16);
  const material = new MeshPhysicalNodeMaterial({ color: 0x240303, clearcoat: .8, roughness: .24 });
  material.emissiveNode = instanceColor;
  const lamps = new InstancedMesh(geometry, material, data.length);
  const forward = new Vector3(0, 0, 1),
    orientation = new Quaternion();
  const matrix = new Matrix4(),
    normal = new Vector3();
  const [, , , nx, , nz] = data[0];
  const sorted = [...data].sort((a, b) => (a[0] - b[0]) * nz - (a[2] - b[2]) * nx);
  sorted.forEach(([x, y, z, dx, dy, dz, r], i) => {
    normal.set(dx, dy, dz).normalize();
    orientation.setFromUnitVectors(forward, normal);
    matrix.compose(new Vector3(x, y, z), orientation, new Vector3(r, r, r));
    lamps.setMatrixAt(i, matrix);
  });
  group.add(lamps);
  const lit = new Color(6, 0.008, 0.003),
    dark = new Color(0.039, 0.005, 0.004);
  let last = -1;
  const update = (count: number) => {
    if (last === count) return;
    last = count;
    for (let i = 0; i < data.length; i++) lamps.setColorAt(i, i < (count * data.length) / 5 ? lit : dark);
    if (lamps.instanceColor) lamps.instanceColor.needsUpdate = true;
  };
  update(0);
  return {
    update,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}
