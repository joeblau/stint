import {
  BufferAttribute,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  PlaneGeometry,
  type BufferGeometry,
  type Material,
  type Texture,
} from 'three/webgpu';
import type { CarState } from '@stint/replay-core/types';
import { atlasColumns } from './assets';
import {
  createBodyPaintMaterial,
  createContactShadowMaterial,
  createRainLampMaterial,
  createTyreMaterial,
  FleetUniforms,
} from './materials';
import { type Articulation, flapMatrix, wheelMatrix } from './pose';
import type { Parts } from './loader';

const pivot = new Matrix4();

/** A full 22-car grid costs 4–5 draw calls per LOD plus a single contact layer. */
export class Batch extends InstancedMesh {
  private readonly data: InstancedBufferAttribute;

  constructor(
    parent: Group,
    name: string,
    geometry: BufferGeometry,
    material: Material,
    capacity: number,
    shadow: boolean,
  ) {
    super(geometry, material, capacity);
    this.name = name;
    this.data = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    geometry.setAttribute('aStint', this.data);
    this.data.setUsage(DynamicDrawUsage);
    this.instanceMatrix.setUsage(DynamicDrawUsage);
    this.count = 0;
    this.frustumCulled = false;
    this.castShadow = shadow;
    this.receiveShadow = shadow;
    parent.add(this);
  }

  addPart(matrix: Matrix4, opacity: number, first = 0, second = 0, skyVisibility = 1) {
    this.setMatrixAt(this.count, matrix);
    this.data.setXYZW(this.count, opacity, first, second, skyVisibility);
    this.count++;
  }

  commit() {
    this.visible = this.count > 0;
    if (this.visible) {
      this.data.needsUpdate = true;
      this.instanceMatrix.needsUpdate = true;
    }
  }
}

export function shadows(parent: Group, count: number) {
  const geometry = new PlaneGeometry(2.7, 6).rotateX(-Math.PI / 2).translate(0, 0.021, -0.24);
  return new Batch(parent, 'Contact', geometry, createContactShadowMaterial(), count, false);
}

const compounds: Readonly<Record<string, number>> = {
  S: 1,
  SOFT: 1,
  H: 2,
  HARD: 2,
  I: 3,
  INTERMEDIATE: 3,
  W: 4,
  WET: 4,
};
type Motion = Pick<
  CarState,
  'distance' | 'steering' | 'frontLeft' | 'frontRight' | 'wheelTravel' | 'opacity' | 'drs' | 'tyre' | 'speedKPH'
>;

export class CarBatches {
  readonly group = new Group();
  readonly body: Batch;
  private readonly rubber;
  private readonly flap: Batch;
  private readonly front: Batch;
  private readonly rear: Batch;
  private readonly led?: Batch;
  private readonly uniforms = new FleetUniforms();
  private readonly all: Batch[] = [];

  constructor(parts: Parts, max: number, venue: boolean, detail: boolean) {
    this.group.name = detail ? 'Detailed cars' : 'Overview cars';
    const paint = createBodyPaintMaterial(parts.paint, parts.paintORM, this.uniforms);
    const rubber = (this.rubber = createTyreMaterial(parts.wheel, parts.wheelORM, parts.normal, this.uniforms));
    // Meshopt strips constant white tints, whereas bodywork uses baked vertex occlusion.
    for (const geometry of [parts.body, parts.flap])
      if (!geometry.hasAttribute('color')) {
        const colors = new Uint8Array(4 * geometry.getAttribute('position').count).fill(255);
        geometry.setAttribute('color', new BufferAttribute(colors, 4, true));
      }
    this.body = new Batch(this.group, 'Chassis', parts.body, paint, max, venue);
    this.flap = new Batch(this.group, 'DRS', parts.flap, paint, max, venue);
    this.front = new Batch(this.group, 'Front wheels', parts.front, rubber, max * 2, venue);
    this.rear = new Batch(this.group, 'Rear wheels', parts.rear, rubber, max * 2, venue);
    this.all.push(this.body, this.flap, this.front, this.rear);
    if (parts.led) {
      const lamp = createRainLampMaterial(this.uniforms);
      this.led = new Batch(this.group, 'Rain light', parts.led, lamp, max, false);
      this.all.push(this.led);
    }
  }

  upgradeTyres(orm?: Texture, normal?: Texture) {
    // Three material references rebind the new textures without recompiling the pipeline.
    if (orm) {
      this.rubber.roughnessMap?.dispose();
      this.rubber.aoMap = this.rubber.roughnessMap = this.rubber.metalnessMap = orm;
    }
    if (normal) {
      this.rubber.normalMap?.dispose();
      this.rubber.normalMap = normal;
    }
  }

  setMode(venue: boolean) {
    for (const batch of this.all) if (batch !== this.led) batch.castShadow = batch.receiveShadow = venue;
  }

  begin(night: number, wetness: number, venue: boolean) {
    this.uniforms.update(night, wetness, venue);
    for (const batch of this.all) batch.count = 0;
  }

  place(car: Motion, matrix: Matrix4, slot: number, playing: boolean, visual?: Articulation, skyVisibility = 1) {
    const u = slot % atlasColumns,
      v = Math.floor(slot / atlasColumns);
    this.body.addPart(matrix, car.opacity, u, v, skyVisibility);
    this.flap.addPart(flapMatrix(visual?.flap ?? !!car.drs, matrix, pivot), car.opacity, u, v, skyVisibility);
    this.led?.addPart(matrix, car.opacity, 0, 0, skyVisibility);
    const compound = compounds[car.tyre || ''] ?? 0;
    // Keep the three-band atlas sample in bounds even when at full race speed.
    const speed = playing ? (car.speedKPH ?? 0) : 0;
    const blur = Math.min(0.9999, Math.max(0, speed - 7) / 38) + Math.min(0.9999, Math.max(0, speed - 45) / 105);
    for (let i = 0; i < 4; i++) {
      const axle = i < 2 ? this.front : this.rear;
      axle.addPart(wheelMatrix(car, matrix, i, pivot, visual), car.opacity, compound, blur, skyVisibility);
    }
  }

  commit() {
    for (const batch of this.all) batch.commit();
  }
}
