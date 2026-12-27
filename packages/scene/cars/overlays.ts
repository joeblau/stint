import {
  CanvasTexture,
  Matrix4,
  PlaneGeometry,
  SRGBColorSpace,
  TorusGeometry,
  Vector3,
  type Camera,
  type Group,
} from 'three/webgpu';
import type { CarState, Driver } from '@stint/replay-core/types';
import { atlasColumns, atlasRows } from './assets';
import { Batch } from './batches';
import { createDriverTagMaterial, createSelectionRingMaterial, FleetUniforms } from './materials';

function buildTagAtlas(drivers: readonly Driver[], slots: Map<string, number>) {
  const canvas = document.createElement('canvas');
  canvas.width = atlasColumns * 86;
  canvas.height = atlasRows * 36;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(2, 2);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = 'bold 11px "IBM Plex Mono", monospace';
  for (const driver of drivers) {
    const slot = slots.get(driver.id)!;
    const x = (slot % atlasColumns) * 43;
    const y = (atlasRows - 1 - Math.floor(slot / atlasColumns)) * 18;
    ctx.fillStyle = 'rgba(9,9,9,.88)';
    ctx.beginPath();
    ctx.roundRect(x, y, 43, 18, 5);
    ctx.fill();
    ctx.fillStyle = driver.color;
    ctx.fillText(driver.id, x + 21.5, y + 9.5, 39);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export class FleetOverlays {
  private ring: Batch;
  private tags?: Batch;
  private readonly uniforms = new FleetUniforms();
  private readonly pose = new Matrix4();
  private readonly side = new Vector3();
  private readonly up = new Vector3();
  private lastTime?: number;
  private showTags = false;
  private showRing = false;

  constructor(parent: Group, drivers: readonly Driver[], slots: Map<string, number>) {
    const torus = new TorusGeometry(2.9, 0.035, 6, 80).rotateX(Math.PI / 2).translate(0, 0.04, 0);
    this.ring = new Batch(parent, 'Selection', torus, createSelectionRingMaterial(this.uniforms), 1, false);
    const atlas = typeof document !== 'undefined' && buildTagAtlas(drivers, slots);
    if (atlas) {
      this.tags = new Batch(
        parent,
        'Driver tags',
        new PlaneGeometry(1, 1),
        createDriverTagMaterial(atlas, this.uniforms),
        drivers.length,
        false,
      );
      this.tags.renderOrder = 100;
    }
  }

  begin(controlsVisible: boolean | number, reducedMotion: boolean, showTags: boolean, showRing: boolean) {
    const now = performance.now();
    const amount = reducedMotion || this.lastTime === undefined ? 1 : Math.min(1, (now - this.lastTime) / 350);
    this.lastTime = now;
    const opacity = this.uniforms.controlsOpacity;
    opacity.value =
      typeof controlsVisible === 'number'
        ? controlsVisible
        : Math.min(1, Math.max(0, opacity.value + (controlsVisible ? amount : -amount)));
    this.showTags = showTags && opacity.value > 0;
    this.showRing = showRing && opacity.value > 0;
    this.ring.count = 0;
    if (this.tags) this.tags.count = 0;
    return opacity.value !== Number(controlsVisible);
  }

  place(car: CarState, chassis: Matrix4, slot: number, selected: boolean, scale: number, ppm: number, camera?: Camera) {
    if (selected && this.showRing) this.ring.addPart(chassis, car.opacity);
    if (!this.showTags || !this.tags || !camera || ppm <= 0) return;
    // Shift in the screen plane to work for both top-down and oblique maps.
    this.up.setFromMatrixColumn(camera.matrixWorld, 1);
    const height = Math.max(29 * scale, ppm * scale * 3.2) / ppm;
    this.up.multiplyScalar(height);
    this.pose
      .extractRotation(camera.matrixWorld)
      .scale(this.side.set(43 / ppm, 18 / ppm, 1))
      .setPosition(car.x + this.up.x, car.y + this.up.y, car.z + this.up.z);
    this.tags.addPart(this.pose, car.opacity, slot % atlasColumns, Math.floor(slot / atlasColumns));
  }
  commit() {
    this.ring.commit();
    this.tags?.commit();
  }
}
