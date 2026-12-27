import { UnsignedByteType, type TextureNode, type WebGPURenderer } from 'three/webgpu';
import { Fn, float, luminance, mix, rtt, uniform, vec2, vec4 } from 'three/tsl';
import { adaptExposure } from './photometry';

const minimumEV = -8, maximumEV = 7, codesPerStop = 65535 / (maximumEV - minimumEV);

/** Center-weighted log luminance. A two-byte asynchronous reading feeds the eye
 * response during playback. Paused frames and camera cuts use the current meter. */
export class ExposureMeter {
  private readonly measured;
  private readonly adapted = uniform(1);
  private readonly instant = uniform(1);
  private target = NaN;
  private generation = 0;
  private reading = false;
  private elapsed = 1;
  readonly exposure;

  constructor(image: TextureNode) {
    const stops = Fn(() => {
      const sum = float(0).toVar();
      let weights = 0;
      for (let y = 0; y < 6; y++)
        for (let x = 0; x < 8; x++) {
          const u = (x + 0.5) / 8,
            v = (y + 0.5) / 6;
          const weight = Math.exp(-6 * ((u - 0.5) ** 2 + (v - 0.55) ** 2));
          sum.addAssign(
            luminance(image.sample(vec2(u, v)).rgb)
              .clamp(.0005, 1024)
              .log2()
              .mul(weight),
          );
          weights += weight;
        }
      const ev = float(Math.log2(.18)).sub(sum.div(weights)).clamp(minimumEV, maximumEV);
      const code = ev.sub(minimumEV).mul(codesPerStop).round();
      const hi = code.div(256).floor();
      return vec4(hi.div(255), code.sub(hi.mul(256)).div(255), 0, 1);
    })();
    this.measured = rtt(stops, 1, 1, { depthBuffer: false, type: UnsignedByteType });
    const rg = this.measured.sample(vec2(.5)).rg;
    const reading = rg.dot(vec2(256 * 255, 255)).div(codesPerStop).add(minimumEV).exp2();
    this.exposure = mix(this.adapted, reading, this.instant);
  }

  update(cut: boolean, moving: boolean, seconds: number) {
    if (cut) {
      this.generation++;
      this.target = NaN;
      this.elapsed = 1;
    }
    this.instant.value = Number(!moving || !Number.isFinite(this.target));
    if (Number.isFinite(this.target))
      this.adapted.value = moving ? adaptExposure(this.adapted.value, this.target, seconds) : this.target;
    this.elapsed += seconds;
  }

  sample(renderer: WebGPURenderer) {
    if (this.reading || this.elapsed < 0.16) return;
    this.elapsed = 0;
    this.reading = true;
    const generation = this.generation;
    void renderer
      .readRenderTargetPixelsAsync(this.measured.renderTarget!, 0, 0, 1, 1)
      .then((bytes) => {
        if (generation !== this.generation) return;
        this.target = 2 ** ((bytes[0] * 256 + bytes[1]) / codesPerStop + minimumEV);
        if (this.instant.value) this.adapted.value = this.target;
      })
      .catch(() => {
        if (generation === this.generation) this.target = NaN;
      })
      .finally(() => {
        this.reading = false;
      });
  }

  dispose() {
    this.generation++;
    this.measured.dispose();
  }
}
