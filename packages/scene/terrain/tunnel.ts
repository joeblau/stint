import {
  BoxGeometry, Color, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Raycaster, Vector3,
} from 'three/webgpu';
import type { Track } from '@stint/replay-core/types';

/** Sample authored tunnel strips and fit recessed luminaires to the actual pit roof. */
export class TunnelFixtures {
  readonly positions: Vector3[] = [];
  private panels: InstancedMesh<BoxGeometry, MeshStandardMaterial>[] = [];

  collect(mesh: Mesh, track: Track, group: Group) {
    const material = mesh.material;
    if (Array.isArray(material)) return;
    if (material.name === 'M_TunnelLight') {
      const points = mesh.geometry.getAttribute('position');
      const position = new Vector3();
      for (let i = 0; i < points.count; i++) {
        position.fromBufferAttribute(points, i).applyMatrix4(mesh.matrixWorld);
        position.y -= .22;
        if (!this.positions.some(light => light.distanceToSquared(position) < 8 ** 2)) {
          this.positions.push(position.clone());
        }
      }
      return;
    }
    if (!mesh.name.includes('PitTunnel_Box')) return;
    const ray = new Raycaster(new Vector3(), new Vector3(0, 1, 0), 2.5, 6);
    const fixtures: Matrix4[] = [];
    let previous: Vector3 | undefined;
    for (let i = 1; i < track.pit.length; i++) {
      ray.ray.origin.fromArray(track.pit[i]);
      if (previous && Math.hypot(previous.x - ray.ray.origin.x, previous.z - ray.ray.origin.z) < 10) continue;
      const roof = ray.intersectObject(mesh, false)[0];
      if (!roof) continue;
      const light = roof.point.clone();
      light.y -= .22;
      this.positions.push(light);
      previous = light;
      const [x, , z] = track.pit[i - 1];
      const yaw = Math.atan2(light.x - x, light.z - z);
      fixtures.push(new Matrix4().makeRotationY(yaw).setPosition(light.x, light.y + .14, light.z));
    }
    if (!fixtures.length) return;
    const panels = new InstancedMesh(new BoxGeometry(.38, .045, 1.2), new MeshStandardMaterial({
      color: 0xfff6e9, emissive: new Color(2.4, 2.2, 1.9), roughness: .48,
    }), fixtures.length);
    fixtures.forEach((matrix, i) => panels.setMatrixAt(i, matrix));
    group.add(panels);
    this.panels.push(panels);
  }

  dispose() {
    for (const panels of this.panels) {
      panels.removeFromParent();
      panels.geometry.dispose();
      panels.material.dispose();
      panels.dispose();
    }
    this.panels.length = this.positions.length = 0;
  }
}
