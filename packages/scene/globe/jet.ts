import {
  Box3, BoxGeometry, CapsuleGeometry, CylinderGeometry, DoubleSide, Group, Mesh, MeshStandardNodeMaterial,
  Vector3, type BufferGeometry,
} from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { dataUrl } from '@stint/replay-core/assets';
import type { Frame } from './view';

function paint(dark = false) {
  return new MeshStandardNodeMaterial({
    color: dark ? 0x292d34 : 0xf3f6fa, metalness: dark ? .2 : .5, roughness: dark ? .6 : .35,
    side: DoubleSide,
  });
}

export function proceduralJet() {
  const model = new Group();
  const white = paint(), dark = paint(true);
  function part(geometry: BufferGeometry, x: number, y: number, z: number, material = white) {
    const mesh = new Mesh(geometry, material);
    mesh.position.set(x, y, z);
    model.add(mesh);
  }
  part(new CapsuleGeometry(1.5, 24, 6, 16).rotateX(Math.PI / 2), 0, 0, 0);
  part(new BoxGeometry(26, .25, 3.4), 0, -.4, 2.5);
  part(new BoxGeometry(8, .22, 1.8), 0, 3.4, 11.5);
  part(new BoxGeometry(.25, 4.6, 2.6), 0, 1.6, 11.2);
  for (const side of [-1, 1]) part(new CylinderGeometry(.7, .7, 3.6, 16).rotateX(Math.PI / 2), side * 1.4, .5, 8.6, dark);
  return model;
}

const jetAxes = new WeakMap<Group, { nose: Vector3; axis: Vector3 }>();

export function normalizeJet(model: Group) {
  const pivot = new Group();
  const bounds = new Box3().setFromObject(model);
  const scale = 30 / Math.max(.0001, bounds.max.z - bounds.min.z);
  model.scale.setScalar(scale);
  model.position.copy(bounds.getCenter(new Vector3())).multiplyScalar(-scale);
  pivot.add(model);
  // The surveyed nose sits below the bounding box center. Locate the actual
  // forward vertex once in normalized coordinates, including child transforms.
  pivot.updateMatrixWorld(true);
  const nose = new Vector3(0, 0, Infinity), tail = new Vector3(0, 0, -Infinity);
  const p = new Vector3();
  model.traverse(child => {
    if (!(child instanceof Mesh)) return;
    const vertices = child.geometry.getAttribute('position');
    for (let i = 0; i < vertices.count; i++) {
      p.fromBufferAttribute(vertices, i).applyMatrix4(child.matrixWorld);
      if (p.z < nose.z) nose.copy(p);
      if (p.z > tail.z) tail.copy(p);
    }
  });
  tail.x = nose.x;
  jetAxes.set(pivot, { nose, axis: tail.sub(nose) });
  return pivot;
}

export async function loadJet() {
  try {
    const { scene } = await new GLTFLoader().loadAsync(dataUrl('globe/g650.glb'));
    if (new Box3().setFromObject(scene).isEmpty()) throw new Error('Empty jet');
    const pearl = paint();
    scene.traverse(child => {
      if (!(child instanceof Mesh)) return;
      for (const material of [child.material].flat()) material.dispose();
      child.material = pearl;
    });
    return normalizeJet(scene);
  } catch { return normalizeJet(proceduralJet()); }
}

export function poseJet(pivot: Group, frame: Frame) {
  const flight = frame.jet;
  pivot.visible = Boolean(flight);
  if (!flight) return;
  const { heading, opacity, altitude, pitch } = flight;
  const lift = 1.004 + .008 * altitude;
  pivot.rotation.set(Math.PI / 2 - .25 - pitch, 0, -heading, 'ZXY');
  const { nose, axis } = jetAxes.get(pivot)!;
  const d = pivot.position.copy(axis).applyQuaternion(pivot.quaternion);
  const pixels = 48 + 18 * altitude;
  const scale = pixels * (frame.cameraRadius - lift) / (frame.focal * Math.hypot(d.x, d.y) + pixels * d.z);
  pivot.scale.setScalar(scale);
  pivot.position.copy(nose).applyQuaternion(pivot.quaternion).multiplyScalar(-scale);
  pivot.position.z += lift;
  pivot.traverse(child => {
    if (!(child instanceof Mesh)) return;
    const material = child.material as MeshStandardNodeMaterial;
    if (material.transparent !== (opacity < .999)) {
      material.transparent = opacity < .999;
      material.needsUpdate = true;
    }
    material.opacity = opacity;
  });
}

export function disposeJet(jet: Group) {
  jet.traverse(child => {
    if (child instanceof Mesh) {
      child.geometry.dispose();
      child.material.dispose();
    }
  });
}
