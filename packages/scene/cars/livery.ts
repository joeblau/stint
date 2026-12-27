import { CanvasTexture, SRGBColorSpace } from 'three/webgpu';
import { grid } from '@stint/replay-core/catalog';
import { normalizeTeam } from '@stint/replay-core/grid';
import type { Driver } from '@stint/replay-core/types';
import { atlasColumns, atlasRows } from './assets';

const ink = '#1e2432',
  accent = '#f6f7fa',
  dark = '#10121a',
  white = '#fffdf6';

function alternative(ctx: CanvasRenderingContext2D, driver: Driver, second: boolean) {
  const base = driver.color;
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, 512, 512);
  ctx.fillStyle = ink;
  ctx.fill(new Path2D('M0 206L32 251 125 432 0 432Z M256 80L185 153 115 276 77 403 256 403Z'));
  ctx.fillStyle = accent;
  ctx.fill(new Path2D('M13 211L46 260 125 414 46 273Z M191 114L173 156 102 286 86 352 120 267 205 121Z'));
  ctx.fillStyle = second ? '#28d0ff' : '#ffe728';
  ctx.fillRect(384, 0, 128, 158);
  ctx.fillStyle = dark;
  ctx.fillRect(384, 83, 128, 43);
  ctx.fillRect(256, 254, 256, 192);
  ctx.fillStyle = base;
  ctx.fillRect(256, 340, 256, 10);
  const swatches = [
    base,
    ink,
    accent,
    '#242631',
    dark,
    '#898d98',
    white,
    '#ff2016',
    second ? '#21c9ff' : '#fff225',
    '#09264d',
    second ? '#dcff00' : dark,
  ];
  swatches.forEach((color, i) => {
    ctx.fillStyle = color;
    ctx.fillRect(i * 32, 448, 32, 64);
  });
}

/** Preserve the compressed atlas for the regular grid. Only substitute or historical
 * entries need a writable copy with updated driver codes, numbers or paint. */
export async function personalizeAtlas(
  image: ImageBitmap,
  drivers: readonly Driver[],
  slots: ReadonlyMap<string, number>,
  signal: AbortSignal,
) {
  const entries = drivers.filter((d) => {
    const tile = grid[slots.get(d.id)!];
    return !tile || tile.id !== d.id || tile.number !== d.number || normalizeTeam(tile.team) !== normalizeTeam(d.team);
  });
  if (!entries.length) return;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  await document.fonts.load('800 58px "Barlow Condensed"');
  await document.fonts.ready;
  signal.throwIfAborted();
  ctx.drawImage(image, 0, 0);
  ctx.scale(image.width / (atlasColumns * 512), image.height / (atlasRows * 512));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const d of entries) {
    const slot = slots.get(d.id)!;
    const second = drivers.find((other) => other.team === d.team)?.id !== d.id;
    ctx.save();
    ctx.translate((slot % atlasColumns) * 512, Math.floor(slot / atlasColumns) * 512);
    if (!grid[slot] || normalizeTeam(d.team) !== normalizeTeam(grid[slot].team)) alternative(ctx, d, second);
    ctx.fillStyle = dark;
    ctx.fillRect(298, 80, 44, 69);
    ctx.fillRect(299, 257, 170, 53);
    ctx.fillStyle = white;
    ctx.font = '800 44px "Barlow Condensed"';
    ctx.fillText(d.id, 384, 288, 160);
    ctx.translate(320, 115);
    ctx.rotate(Math.PI);
    ctx.font = '800 58px "Barlow Condensed"';
    ctx.fillText(String(d.number), 0, 0, 42);
    ctx.restore();
  }
  const atlas = new CanvasTexture(canvas);
  atlas.flipY = false;
  atlas.anisotropy = 4;
  atlas.colorSpace = SRGBColorSpace;
  return atlas;
}
