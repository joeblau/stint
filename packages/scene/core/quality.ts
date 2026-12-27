import type { StintCapabilities } from './capabilities';

export type Quality = 'low' | 'auto' | 'high';

export function isDetailed(caps: StintCapabilities, quality: Quality, photorealReplay = false) {
  if (caps.backend === 'canvas2d' || quality === 'low') return false;
  return (
    photorealReplay ||
    quality === 'high' ||
    (quality === 'auto' &&
      !caps.isSoftwareGPU &&
      caps.maxTextureDimension2D >= 8192 &&
      (globalThis.navigator?.hardwareConcurrency || 6) >= 6)
  );
}

/** Per-viewport state. The photoreal setting is sampled on open, never mid-session. */
export class AdaptiveResolution {
  private total = 0;
  private count = 0;
  private fast = 0;
  scale: number;

  constructor(
    readonly quality: Quality,
    readonly photorealReplay = false,
    readonly detailed = quality !== 'low',
  ) {
    this.scale = quality === 'auto' && !photorealReplay ? 0.72 : 1;
  }

  size(width: number, height: number, dpr = 1) {
    const high = this.photorealReplay || this.quality === 'high';
    const budget = high ? 3_686_400 : this.detailed ? 2_073_600 : 921_600;
    const density = Math.min(
      dpr,
      high ? 2 : this.detailed ? 1.5 : 1.25,
      Math.sqrt(budget / Math.max(1, width * height)),
    );
    const ratio = density * this.scale;
    return { width: Math.max(1, Math.floor(width * ratio)), height: Math.max(1, Math.floor(height * ratio)) };
  }

  /** True only when the viewport's backing resolution must be changed. */
  sample(deltaMs: number, playing: boolean) {
    if (this.quality !== 'auto' || this.photorealReplay) return false;
    if (!playing) {
      this.total = this.count = this.fast = 0;
      return false;
    }
    if (!Number.isFinite(deltaMs) || deltaMs < 4 || deltaMs > 175) return false;
    this.total += deltaMs;
    if (++this.count < 45) return false;
    const mean = this.total / this.count;
    this.total = this.count = 0;
    const old = this.scale;
    if (mean > 32) this.scale = Math.max(0.61, old - 0.14);
    if (mean < 19 && ++this.fast >= 3) this.scale = Math.min(1, old + 0.07);
    if (mean >= 19 || this.fast >= 3) this.fast = 0;
    return old !== this.scale;
  }
}
