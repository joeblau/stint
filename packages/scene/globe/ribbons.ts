import { Group, Line2NodeMaterial } from 'three/webgpu';
import { Line2 } from 'three/addons/lines/webgpu/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import type { Circuit } from '@stint/replay-core/types';
import { basis, type Leg, type Point3 } from './geodesy';
import { seasonRoutes } from './routes';
import type { Frame } from './view';

function ribbon(points: Point3[], radius: number, color: number, opacity: number) {
  const positions = points.flatMap(p => [p.x * radius, p.y * radius, p.z * radius]);
  const geometry = new LineGeometry().setPositions(positions);
  const material = new Line2NodeMaterial({ color, opacity, transparent: true, depthWrite: false,
    toneMapped: false, dashSize: 4, gapSize: 5, scale: 1 });
  const line = new Line2(geometry, material);
  line.computeLineDistances();
  line.frustumCulled = false;
  return line;
}

/** Three's TSL Line2 material expands ribbon segments in clip space. Supply the
 * distance attribute in projected CSS pixels for stable dash cadence near the limb. */
export function createRoutes(circuits: Circuit[]) {
  const group = new Group();
  const legs = seasonRoutes(circuits).map(route => {
    const line = ribbon(route.points, 1.0012, 0xf5f5f5, .75);
    group.add(line);
    return { ...route, line };
  });
  const shell = 1.0022;
  const trail = ribbon(Array.from({ length: 721 }, () => ({ x: 0, y: 0, z: 1 })), shell, 0xe10600, .95);
  trail.renderOrder = 1;
  trail.visible = false;
  group.add(trail);

  function setFlownTrail(leg: Leg | undefined, progress: number) {
    trail.visible = !!leg && progress > 0;
    if (!leg || !trail.visible) return;
    const steps = Math.max(1, Math.ceil(leg.arc * progress * 720 / Math.PI));
    const start = trail.geometry.getAttribute('instanceStart'), end = trail.geometry.getAttribute('instanceEnd');
    let p = leg.at(0);
    for (let i = 0; i < steps; i++) {
      start.setXYZ(i, p.x * shell, p.y * shell, p.z * shell);
      p = leg.at(progress * (i + 1) / steps);
      end.setXYZ(i, p.x * shell, p.y * shell, p.z * shell);
    }
    start.needsUpdate = true;
    trail.geometry.instanceCount = steps;
  }

  function update(frame: Frame, selected: Circuit | null, completed: ReadonlySet<string>, dpr: number) {
    group.rotation.set(frame.lat * Math.PI / 180, -frame.lon * Math.PI / 180, 0);
    const { rotate } = basis(frame);
    trail.material.linewidth = 2.4 * dpr;
    for (const { to, from, points, line } of legs) {
      const active = selected?.id === from.id || selected?.id === to.id;
      const done = completed.has(to.id);
      const material = line.material;
      material.color.setHex(done ? 0xf5f5f5 : 0xa7a7a7);
      material.dashed = !done;
      material.opacity = (done ? .75 : .50) + (active ? .15 : 0);
      material.linewidth = 1.6 * dpr;
      if (done) continue;
      const start = line.geometry.getAttribute('instanceDistanceStart'), end = line.geometry.getAttribute('instanceDistanceEnd');
      let lastX = 0, lastY = 0, length = 0;
      for (let i = 0; i < points.length; i++) {
        const p = rotate(points[i]);
        const k = frame.focal / (frame.cameraRadius - p.z);
        const x = p.x * k, y = p.y * k;
        if (i) {
          start.setX(i - 1, length);
          length += Math.hypot(x - lastX, y - lastY);
          end.setX(i - 1, length);
        }
        lastX = x;
        lastY = y;
      }
      start.needsUpdate = true;
    }
  }
  return { group, update, setFlownTrail, dispose() {
    for (const line of [...legs.map(r => r.line), trail]) {
      line.geometry.dispose();
      line.material.dispose();
    }
  } };
}
