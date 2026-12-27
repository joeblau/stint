import {
  AdditiveBlending, BoxGeometry, Color, CylinderGeometry, Group, InstancedBufferAttribute,
  InstancedMesh, MathUtils, Matrix4, NodeMaterial, MeshStandardMaterial,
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
  private emitters: Vector3[] = [];
  private halos?: InstancedMesh<PlaneGeometry, NodeMaterial>;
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
    if (detailed) {
      for (const beam of this.beams.slice(0, 2)) {
        beam.castShadow = true;
        beam.shadow.mapSize.setScalar(512);
        beam.shadow.camera.near = .5;
        beam.shadow.camera.far = 90;
        beam.shadow.normalBias = .025;
        beam.shadow.radius = 2;
        beam.shadow.autoUpdate = false;
      }
    }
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
      const heads = new InstancedMesh(new BoxGeometry(2.3, .48, .33), new MeshStandardMaterial({
        color: 0xabb2bd, metalness: .45, roughness: .36, emissive: new Color(3, 2.9, 2.6),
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
    this.emitters = Array.from({ length: positions.length / 3 }, (_, i) => new Vector3().fromArray(positions, 3 * i));
    const geometry = new PlaneGeometry();
    geometry.setAttribute('emitter', new InstancedBufferAttribute(new Float32Array(positions), 3));
    const material = new NodeMaterial();
    Object.assign(material, {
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

  update(sources: Source[], night: number, center: Vector3, height: number, workingScale = 3.2 / 1200,
    tunnelLights: Vector3[] = []) {
    this.fittings.visible = night > .005;
    const indoors = tunnelLights.some(p => center.y < p.y + .4 && p.distanceToSquared(center) < 14 ** 2);
    if (!this.fittings.visible && !indoors) {
      for (const light of this.beams) {
        light.intensity = 0;
        light.distance = 1;
        light.position.y = -10_000;
      }
      return;
    }
    if (this.fittings.visible && (sources !== this.sources || !this.halos)) this.install(sources);
    this.gain.value = night;
    this.height.value = height;
    const emitters = indoors ? tunnelLights : this.emitters;
    const surveyed = sources.length > 0;
    const radius = indoors ? 18 : 90;
    this.nearest.fill((indoors ? 65 : radius) ** 2);
    this.indices.fill(-1);
    // Keep a fixed, small shader light count. Far emitters need only a halo.
    for (let i = 0; i < emitters.length; i++) {
      const d = emitters[i].distanceToSquared(center);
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
    // One shadowed slot represents the whole bank, so moving panels between
    // clusters cannot leak unshadowed light through pit roofs.
    const cutoff = this.nearest[this.beams.length];
    for (let rank = 0; rank < this.beams.length; rank++) {
      const light = this.beams[rank];
      const i = this.indices[rank];
      if (i < 0) {
        light.intensity = 0;
        light.distance = 1;
        continue;
      }
      light.position.copy(emitters[i]);
      light.shadow.needsUpdate = light.castShadow;
      const fade = 1 - MathUtils.smoothstep(this.nearest[rank], .72 * cutoff, cutoff);
      light.distance = radius;
      // E = I / r² on axis: 1500 lx at 21 m (survey) or 11 m (portable mast).
      const candela = indoors ? 480 * 4 ** 2 : 1500 * (surveyed ? 21 ** 2 : 11 ** 2);
      light.intensity = candela * workingScale * fade * (indoors ? 1 : night);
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
