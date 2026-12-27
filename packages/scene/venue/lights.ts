import {
  AdditiveBlending, BoxGeometry, Color, CylinderGeometry, Group, InstancedBufferAttribute,
  InstancedMesh, MathUtils, Matrix4, MeshBasicMaterial, MeshBasicNodeMaterial, MeshStandardMaterial,
  PlaneGeometry, PointLight, Vector3, type WebGPURenderer,
} from 'three/webgpu';
import {
  attribute, cameraProjectionMatrix, cameraViewMatrix, positionGeometry, smoothstep,
  uniform, varying, vec3, vec4, viewportSize,
} from 'three/tsl';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { preserveSurface } from './transparent';
import { capabilitiesOf } from '../core/capabilities';
import { sampleRoad } from '@stint/replay-core/road';
import type { Track } from '@stint/replay-core/types';

type Source = { x: number; y: number; z: number };

/**
 * Use surveyed fixtures at night races. In the artificial night setting on
 * unlit tracks, add a removable bank of lights beyond the barriers.
 */
export class TrackLights {
  readonly group = new Group();
  private readonly beams: PointLight[];
  private readonly nearest: Float64Array;
  private readonly indices: Int32Array;
  private sources?: Source[];
  private halos?: InstancedMesh<PlaneGeometry, MeshBasicNodeMaterial>;
  private readonly gain = uniform(0);
  private readonly height = uniform(1);
  private readonly fittings = new Group();

  private readonly lighting?: ClusteredLighting;
  private readonly previous?: WebGPURenderer['lighting'];

  constructor(private track: Track, private renderer: WebGPURenderer, detailed: boolean) {
    const clustered = detailed && capabilitiesOf(renderer).compute;
    if (clustered) {
      this.previous = renderer.lighting;
      renderer.lighting = this.lighting = new ClusteredLighting(64, 64, 16, 64);
    }
    // Keep the same slots all day. Swapping lights would force material recompilation.
    this.beams = Array.from({ length: clustered ? 64 : 8 }, () => new PointLight(0xfff6e9, 0, 90, 2));
    this.nearest = new Float64Array(this.beams.length + 1);
    this.indices = new Int32Array(this.beams.length + 1);
    this.fittings.visible = false;
    this.group.add(this.fittings, ...this.beams);
  }

  private install(survey: Source[]) {
    this.clear();
    this.sources = survey;
    const positions: number[] = [];
    for (const {x, y, z} of survey) positions.push(x, y, z);
    if (!positions.length) {
      const count = Math.floor(this.track.length / 34);
      const posts = new InstancedMesh(new CylinderGeometry(.075, .155, 15, 6), new MeshStandardMaterial({
        color: 0x707a88, roughness: .5, metalness: .6,
      }), count);
      const heads = new InstancedMesh(new BoxGeometry(2.3, .48, .33), new MeshBasicMaterial({
        color: new Color(3, 2.9, 2.6),
      }), count);
      const matrix = new Matrix4();
      let size = 0;
      for (let i = 0; i < count; i++) {
        const s = this.track.length * (i + .5) / count;
        if (this.track.tunnels?.some(t => t.from <= t.to
          ? t.from <= s && s < t.to : t.from <= s || s < t.to)) continue;
        const side = i % 2 ? -1 : 1;
        const p = sampleRoad(this.track, s, side * (sampleRoad(this.track, s).halfWidth + 4.3));
        const y = p.y + 11;
        posts.setMatrixAt(size, matrix.makeTranslation(p.x, y - 7.5, p.z));
        matrix.makeRotationY(-MathUtils.degToRad(p.heading) + Math.PI / 2).setPosition(p.x, y, p.z);
        heads.setMatrixAt(size, matrix);
        positions.push(p.x, y, p.z);
        size++;
      }
      posts.count = heads.count = size;
      this.fittings.add(posts, heads);
    }

    // Perspective-correct billboard. All four corners share one view-space depth.
    const geometry = new PlaneGeometry();
    geometry.setAttribute('emitter', new InstancedBufferAttribute(new Float32Array(positions), 3));
    const material = new MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, blending: AdditiveBlending, fog: false,
    });
    preserveSurface(material);
    const eye = cameraViewMatrix.mul(vec4(attribute('emitter', 'vec3'), 1));
    const projected = cameraProjectionMatrix.mul(eye);
    const depth = eye.z.negate();
    const diameter = this.height.mul(4.4).mul(cameraProjectionMatrix.mul(vec4(0, 1, 0, 0)).y)
      .div(depth.max(1)).clamp(2, 165);
    const shift = positionGeometry.xy.mul(diameter).mul(2).mul(projected.w).div(viewportSize);
    material.vertexNode = vec4(projected.xy.add(shift), projected.zw);
    const fade = varying(smoothstep(95, 370, depth).oneMinus());
    const uv = varying(positionGeometry.xy);
    const r2 = uv.dot(uv);
    const halo = r2.mul(-26).exp().mul(.18).add(r2.mul(-195).exp().mul(.72));
    material.outputNode = vec4(vec3(1, .94, .82), this.gain.mul(fade).mul(halo));
    this.halos = new InstancedMesh(geometry, material, positions.length / 3);
    this.halos.frustumCulled = false;
    this.fittings.add(this.halos);
  }

  update(sources: Source[], night: number, center: Vector3, height: number) {
    this.fittings.visible = night > .005;
    if (!this.fittings.visible) {
      for (const light of this.beams) {
        light.intensity = 0;
        light.distance = 1;
        light.position.y = -10_000;
      }
      return;
    }
    if (sources !== this.sources || !this.halos) this.install(sources);
    const halos = this.halos!;
    this.gain.value = night;
    this.height.value = height;
    const p = halos.geometry.getAttribute('emitter');
    const surveyed = sources.length > 0;
    const radius = 90;
    this.nearest.fill(radius * radius);
    this.indices.fill(-1);
    // Keep a fixed, small shader light count. Far emitters need only a halo.
    for (let i = 0; i < p.count; i++) {
      const d = (p.getX(i) - center.x) ** 2 + (p.getY(i) - center.y) ** 2 + (p.getZ(i) - center.z) ** 2;
      let rank = this.nearest.length - 1;
      if (d >= this.nearest[rank]) continue;
      while (rank > 0 && d < this.nearest[rank - 1]) {
        this.nearest[rank] = this.nearest[rank - 1];
        this.indices[rank] = this.indices[rank - 1];
        rank--;
      }
      this.nearest[rank] = d;
      this.indices[rank] = i;
    }
    // A surveyed pylon represents a whole bank of LED panels. Split the
    // luminous power across its face, preserving total energy at every LOD.
    let active = this.indices.indexOf(-1);
    if (active < 0) active = this.beams.length;
    const panels = surveyed ? Math.max(1, Math.min(32, Math.floor(this.beams.length / Math.max(1, active)))) : 1;
    const cutoff = this.nearest[this.beams.length];
    for (let slot = 0; slot < this.beams.length; slot++) {
      const light = this.beams[slot];
      const rank = Math.floor(slot / panels);
      const i = this.indices[rank];
      if (i < 0) {
        light.intensity = 0;
        light.distance = 1;
        continue;
      }
      light.position.fromBufferAttribute(p, i);
      if (panels > 1) {
        const angle = 2 * Math.PI * (slot % panels) / panels;
        light.position.x += 1.15 * Math.cos(angle);
        light.position.z += 1.15 * Math.sin(angle);
      }
      const fade = 1 - MathUtils.smoothstep(this.nearest[rank], .72 * cutoff, cutoff);
      light.distance = radius;
      light.intensity = (surveyed ? 1760 : 490) * fade * night / panels;
    }
  }

  private clear() {
    for (const obj of this.fittings.children) {
      if (obj instanceof InstancedMesh) {
        obj.geometry.dispose();
        obj.material.dispose();
        obj.dispose();
      }
    }
    this.fittings.clear();
    this.halos = undefined;
    this.sources = undefined;
  }

  dispose() {
    this.clear();
    this.beams.forEach(light => light.dispose());
    this.group.removeFromParent();
    if (this.lighting && this.previous) {
      if (this.renderer.lighting === this.lighting) this.renderer.lighting = this.previous;
      this.lighting.dispose();
    }
  }
}
