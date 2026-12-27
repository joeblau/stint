import {
  Data3DTexture,
  DataTexture,
  DataUtils,
  HalfFloatType,
  LinearFilter,
  Vector2,
  RGBAFormat,
} from 'three/webgpu';
import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js';
import { normalWorld, positionWorld, texture, uniform } from 'three/tsl';

/** World-space lightmap above the racing surface and a separate ground-radiance
 * field for the moving fleet. Both encode linear, unit-illuminance coefficients. */
export class BakedIrradiance {
  private readonly origin = uniform(new Vector2());
  private readonly inverseSize = uniform(new Vector2(1, 1));
  readonly strength = uniform(0);
  private readonly flat = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  private map = this.flat;
  private readonly sample;
  readonly irradiance;
  readonly visibility;
  probes?: LightProbeGrid;
  private atlas?: Data3DTexture;

  constructor() {
    this.flat.minFilter = this.flat.magFilter = LinearFilter;
    this.flat.needsUpdate = true;
    this.sample = texture(this.flat, positionWorld.xz.sub(this.origin).mul(this.inverseSize));
    this.sample.mergeable = false;
    this.irradiance = this.sample.rgb.mul(this.strength).mul(normalWorld.y.mul(0.5).add(0.5));
    this.visibility = this.sample.a;
  }

  visibilityAt(x: number, z: number) {
    const { width, height, data } = this.map.image;
    if (!data) return 1;
    const u = Math.max(0, Math.min(width - 1, (x - this.origin.value.x) * this.inverseSize.value.x * width - .5));
    const v = Math.max(0, Math.min(height - 1, (z - this.origin.value.y) * this.inverseSize.value.y * height - .5));
    const i = Math.floor(u), j = Math.floor(v);
    const offset = (row: number, col: number) => data[4 * (row * width + col) + 3];
    const blendRow = (row: number) => offset(row, i) * (1 - (u - i)) + offset(row, Math.min(i + 1, width - 1)) * (u - i);
    return (blendRow(j) * (1 - (v - j)) + blendRow(Math.min(j + 1, height - 1)) * (v - j)) / 255;
  }

  install(buffer: ArrayBuffer, minY: number, maxY: number) {
    const header = new DataView(buffer);
    if (buffer.byteLength < 24 || header.getUint32(0) !== 0x53474931) throw Error('Invalid venue lightmap');
    const width = header.getUint16(4, true),
      height = header.getUint16(6, true);
    const [x, z, dx, dz] = [8, 12, 16, 20].map((offset) => header.getFloat32(offset, true));
    const area = width * height;
    if (
      !area ||
      width > 1024 ||
      height > 1024 ||
      buffer.byteLength !== 24 + 7 * area ||
      ![x, z, dx, dz].every(Number.isFinite) ||
      dx <= 0 ||
      dz <= 0
    )
      throw Error('Invalid irradiance bounds');
    this.origin.value.set(x, z);
    this.inverseSize.value.set(1 / dx, 1 / dz);
    const ground = new Uint8Array(buffer, 24 + 4 * area);
    this.map = new DataTexture(new Uint8Array(buffer, 24, 4 * area), width, height);
    this.map.minFilter = this.map.magFilter = LinearFilter;
    this.map.needsUpdate = true;
    this.sample.value = this.map;

    // LightProbeGrid packs nine RGB SH coefficients into seven RGBA volumes.
    // Keep the complete padded atlas within the minimum 256-slice device limit.
    const nx = Math.min(96, width),
      nz = Math.min(34, height),
      slices = nz + 2;
    const packed = new Uint16Array(4 * nx * slices * 7);
    for (let j = 0; j < slices; j++)
      for (let i = 0; i < nx; i++) {
        const row = Math.min(nz - 1, Math.max(0, j - 1));
        const left = Math.floor((i * width) / nx),
          right = Math.floor(((i + 1) * width) / nx);
        const top = Math.floor((row * height) / nz),
          bottom = Math.floor(((row + 1) * height) / nz);
        const count = (right - left) * (bottom - top);
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let v = top; v < bottom; v++)
            for (let u = left; u < right; u++) {
              sum += ground[3 * (v * width + u) + c];
            }
          const albedo = sum / (255 * count);
          const index = 4 * (j * nx + i);
          // Project Lambertian ground radiance (albedo / pi) over the lower hemisphere.
          packed[index + c] = DataUtils.toHalfFloat(0.56419 * albedo);
          const vertical = c === 0 ? index + 3 : index + 4 * nx * slices + c - 1;
          packed[vertical] = DataUtils.toHalfFloat(-0.4886 * albedo);
        }
      }
    const probe = (this.probes = new LightProbeGrid(dx, maxY - minY + 80, dz, nx, 1, nz));
    probe.position.set(x + dx / 2, (minY + maxY) / 2 + 25, z + dz / 2);
    probe.updateBoundingBox();
    const atlas = (this.atlas = new Data3DTexture(packed, nx, 1, slices * 7));
    atlas.type = HalfFloatType;
    atlas.format = RGBAFormat;
    atlas.minFilter = atlas.magFilter = LinearFilter;
    atlas.needsUpdate = true;
    probe.texture = atlas;
  }

  dispose() {
    if (this.map !== this.flat) this.map.dispose();
    this.flat.dispose();
    this.probes?.removeFromParent();
    this.probes?.dispose();
    this.atlas?.dispose();
  }
}
