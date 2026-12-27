// bun tools/bench/venue-color.ts reference.jpg replay.png grass:.18,.62:.22,.65:.015 shade:...
// Each patch gives normalized reference and replay centers, then a normalized half-width.
import sharp from 'sharp';

type RGB = [number, number, number];
export interface Patch {
  name: string;
  reference: RGB;
  replay: RGB;
}

const channels = [0, 1, 2] as const;
const linear = (srgb: number) => (srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4);

/** Equal weight per material patch. Solve the diagonal least-squares gain in
 * linear display RGB; its common component is exposure, its ratios are white balance. */
export function fitGrade(patches: Patch[]) {
  if (!patches.length) throw Error('Select at least one reference patch');
  const gain = channels.map((c) => {
    const xx = patches.reduce((sum, p) => sum + p.replay[c] ** 2, 0);
    if (!xx) throw Error('Reference fit requires non-black replay samples in every channel');
    return patches.reduce((sum, p) => sum + p.replay[c] * p.reference[c], 0) / xx;
  });
  const error = (g: number[]) =>
    Math.sqrt(
      patches.reduce(
        (sum, p) =>
          sum + channels.reduce<number>((total, c) => total + (p.replay[c] * g[c] - p.reference[c]) ** 2, 0),
        0,
      ) /
        (3 * patches.length),
    );
  return { gain, beforeRMSE: error([1, 1, 1]), afterRMSE: error(gain), patches };
}

async function sampler(path: string) {
  const {
    data,
    info: { width, height },
  } = await sharp(path).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return (center: number[], radius: number) => {
    if (
      center.length !== 2 ||
      !center.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
      !Number.isFinite(radius) ||
      radius <= 0 ||
      radius > 0.5
    )
      throw Error('Invalid normalized patch');
    const [x, y] = center;
    const rgb: RGB = [0, 0, 0];
    const left = Math.max(0, Math.floor((x - radius) * width)),
      top = Math.max(0, Math.floor((y - radius) * height));
    const right = Math.min(width, Math.ceil((x + radius) * width)),
      bottom = Math.min(height, Math.ceil((y + radius) * height));
    for (let j = top; j < bottom; j++)
      for (let i = left; i < right; i++) {
        for (const c of channels) rgb[c] += linear(data[3 * (j * width + i) + c] / 255);
      }
    for (const c of channels) rgb[c] /= (right - left) * (bottom - top);
    return rgb;
  };
}

if (import.meta.main) {
  const [reference, replay, ...regions] = process.argv.slice(2);
  if (!regions.length)
    throw Error(
      'Usage: bun tools/bench/venue-color.ts reference.jpg replay.png name:refX,refY:viewX,viewY:radius ...',
    );
  const [ref, view] = await Promise.all([sampler(reference), sampler(replay)]);
  const patches = regions.map((region) => {
    const [name, a, b, size] = region.split(':');
    if (!name || !a || !b || !size) throw Error('Invalid region ' + region);
    return {
      name,
      reference: ref(a.split(',').map(Number), Number(size)),
      replay: view(b.split(',').map(Number), Number(size)),
    };
  });
  console.log(JSON.stringify(fitGrade(patches), null, 2));
}
