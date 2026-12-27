import { dataUrl } from '@stint/replay-core/assets';
import { basis } from './geodesy';
import type { Frame } from './view';

interface Atlas {
  width: number;
  data?: Uint8ClampedArray;
  image: HTMLImageElement;
}

export interface CanvasEarth {
  readonly available: boolean;
  draw(frame: Frame, preparing: boolean, moving: boolean): boolean;
  dispose(): void;
}

/**
 * Perspective fallback for disabled or lost GL contexts. Read the atlases
 * once and sample the visible cap. Routes use the same projection as WebGL.
 */
export function canvasEarth(canvas: HTMLCanvasElement, invalidate: () => void): CanvasEarth {
  const context = canvas.getContext('2d');
  if (!context) {
    return {
      available: false,
      draw: () => false,
      dispose() {},
    };
  }
  const ctx2d = context;
  let disposed = false;
  function atlas(name: string): Atlas {
    const image = new Image();
    const result: Atlas = { image, width: 0 };
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      if (disposed || !image.width || !image.height) return;
      const source = document.createElement('canvas');
      source.width = image.width;
      source.height = image.height;
      const ctx = source.getContext('2d');
      if (!ctx) return;
      try {
        ctx.drawImage(image, 0, 0);
        result.data = ctx.getImageData(0, 0, source.width, source.height).data;
        result.width = image.width;
        invalidate();
      } catch {
        result.data = undefined;
        result.width = 0;
      }
    };
    image.src = dataUrl('globe/2k_earth_' + name + '.jpg');
    return result;
  }
  const day = atlas('daymap'), night = atlas('nightmap'), clouds = atlas('clouds');
  let buffer: ImageData | undefined;

  function draw(frame: Frame, _preparing: boolean, moving: boolean) {
    if (disposed) return false;
    const { width, height, cx, cy, radius } = frame;
    const deviceRatio = (typeof window !== 'undefined' ? window.devicePixelRatio : globalThis.devicePixelRatio) || 1;
    const maxSpan = Math.min(radius * 2, Math.max(width, height));
    if (maxSpan <= 0) return false;
    const quality = Math.min(deviceRatio, (moving ? 400 : 1250) / maxSpan);
    const left = Math.max(0, cx - radius), top = Math.max(0, cy - radius);
    const w = Math.ceil((Math.min(width, cx + radius) - left) * quality);
    const h = Math.ceil((Math.min(height, cy + radius) - top) * quality);
    if (w <= 0 || h <= 0) return false;
    if (!buffer || w !== canvas.width || h !== canvas.height) {
      canvas.width = w;
      canvas.height = h;
      buffer = ctx2d.createImageData(w, h);
    }
    if (canvas.style) canvas.style.cssText = `left:${left}px;top:${top}px;width:${w / quality}px;height:${h / quality}px`;
    const { east, north, up } = basis(frame);
    const atlasWidth = day.width || night.width || clouds.width;
    const atlasHeight = atlasWidth / 2;
    const pixels = buffer.data;
    if (!atlasWidth) return false;
    for (let j = 0; j < h; j++) {
      const ry = (cy - top - (j + .5) / quality) / frame.focal;
      for (let i = 0; i < w; i++) {
        const out = (j * w + i) * 4;
        const rx = (left + (i + .5) / quality - cx) / frame.focal;
        const r2 = rx * rx + ry * ry;
        const z2 = 1 - (frame.cameraRadius ** 2 - 1) * r2;
        if (z2 < 0) { pixels[out + 3] = 0; continue; }
        const d = (frame.cameraRadius - Math.sqrt(z2)) / (1 + r2);
        const x = rx * d, y = ry * d, z = frame.cameraRadius - d;
        const gx = east.x * x + north.x * y + up.x * z;
        const gy = east.y * x + north.y * y + up.y * z;
        const gz = east.z * x + north.z * y + up.z * z;
        const u = Math.trunc((Math.atan2(gx, gz) / (2 * Math.PI) + .5) * atlasWidth) % atlasWidth;
        const v = Math.min(atlasHeight - 1, Math.trunc((.5 - Math.asin(gy) / Math.PI) * atlasHeight));
        const src = (v * atlasWidth + u) * 4;

        const sun = Math.max(0, -.86 * x + .47 * y - .18 * z);
        const light = .11 + .57 * sun;
        const rim = (1 - Math.sqrt(z2 / (1 + r2))) ** 3 * (.54 + y * .43 - x * .41);
        const haze = (clouds.data?.[src] ?? 0) * (.09 + .48 * sun);
        const city = Math.max(0, (night.data?.[src] ?? 0) - 18) * Math.max(0, 1 - 3 * sun);
        pixels[out] = (day.data?.[src] ?? 12) * light + haze * .65 + city * 1.4 + 112 * rim;
        pixels[out + 1] = (day.data?.[src + 1] ?? 22) * light + haze * .83 + city + 6 + 185 * rim;
        pixels[out + 2] = (day.data?.[src + 2] ?? 38) * light + haze + city * .58 + 14 + 259 * rim;
        pixels[out + 3] = Math.min(1, z2 * radius * quality * .5) * 255;
      }
    }
    ctx2d.putImageData(buffer, 0, 0);
    return false;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const map of [day, night, clouds]) {
      map.image.onload = null;
      map.data = undefined;
    }
  }
  return { available: true, draw, dispose };
}
