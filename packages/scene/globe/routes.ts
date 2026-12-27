import type { Circuit } from '@stint/replay-core/types';
import { basis, greatCircle, type Leg, type Point3 } from './geodesy';
import { projectGlobePoint, type Frame } from './view';

export function seasonRoutes(circuits: Circuit[]) {
  const season = circuits.filter(c => c.round > 0).sort((a, b) => a.round - b.round);
  return season.slice(1).map((to, i) => {
    const leg = greatCircle(season[i], to);
    const steps = Math.max(1, Math.ceil(leg.arc * 720 / Math.PI));
    const points = Array.from({ length: steps + 1 }, (_, t) => leg.at(t / steps));
    return { to, from: season[i], points };
  });
}

export { flightCenter, pins, type Pin } from './pins';

export function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
  const deviceRatio = (typeof window !== 'undefined' ? window.devicePixelRatio : globalThis.devicePixelRatio) || 1;
  const area = width * height;
  const dpr = Math.min(deviceRatio, 2, area > 0 ? Math.sqrt(4_000_000 / area) : 2);
  const w = Math.max(0, Math.round(width * dpr)), h = Math.max(0, Math.round(height * dpr));
  const changed = canvas.width !== w || canvas.height !== h;
  if (changed) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return { ctx: null, changed };
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, changed };
}

/** A fixed sky remains still during direct manipulation and never requires a render loop. */
export function drawSky(sky: HTMLCanvasElement, width: number, height: number) {
  const { ctx } = sizeCanvas(sky, width, height);
  if (!ctx) return false;
  ctx.clearRect(0, 0, width, height);
  let seed = 2299;
  const random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296);
  for (let i = 0; i < width * height / 1130; i++) {
    const x = random() * width, y = random() * height;
    const size = random() ** 4;
    ctx.fillStyle = 'rgba(197,220,249,' + (.12 + size * .53) + ')';
    ctx.beginPath();
    ctx.arc(x, y, .29 + size * .56, 0, Math.PI * 2);
    ctx.fill();
  }
  return true;
}

export function drawRoutes(
  overlay: HTMLCanvasElement,
  frame: Frame,
  routes: ReturnType<typeof seasonRoutes>,
  selected: Circuit | null,
  completed: ReadonlySet<string>,
  trail: Leg | undefined,
  progress: number,

) {
  const { width, height, cx, cy, jet } = frame;
  const { ctx } = sizeCanvas(overlay, width, height);
  if (!ctx) return false;
  const context = ctx;
  const { rotate } = basis(frame);
  context.clearRect(0, 0, width, height);
  context.lineCap = 'round';
  let joined = false;
  let lastX = 0, lastY = 0;
  function vertex(p: Point3) {
    const point = projectGlobePoint(frame, p, rotate);
    if (!point) { joined = false; return; }
    const { x, y } = point;
    if (joined && Math.hypot(x - lastX, y - lastY) < width * .4) context.lineTo(x, y);
    else context.moveTo(x, y);
    lastX = x;
    lastY = y;
    joined = true;
  }

  for (const { from, to, points } of routes) {
    const active = to.id === selected?.id || from.id === selected?.id;
    const done = completed.has(to.id);
    ctx.strokeStyle = done ? '#F5F5F5' : '#A7A7A7';
    ctx.setLineDash(done ? [] : [4, 5]);
    ctx.lineWidth = 1.6;
    ctx.globalAlpha = (done ? .75 : .50) + (active ? .15 : 0);
    ctx.beginPath();
    joined = false;
    for (const point of points) vertex(point);
    ctx.stroke();
  }

  if (trail && progress > 0) {
    ctx.setLineDash([]);
    ctx.strokeStyle = '#E10600';
    ctx.globalAlpha = .95;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    joined = false;
    const steps = Math.max(2, Math.ceil(trail.arc * progress * 720 / Math.PI));
    for (let i = 0; i <= steps; i++) vertex(trail.at(progress * i / steps));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  if (!jet) return true;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(jet.heading);
  ctx.globalAlpha = jet.opacity;
  const s = (48 + jet.altitude * 18) / 60;
  ctx.scale(s, s);
  ctx.translate(0, 30);
  ctx.fillStyle = '#f7faff';
  if (typeof Path2D !== 'undefined') {
    ctx.fill(new Path2D('M0 -30Q3 -27 3 -18L3 -5L29 10L29 14L3 7L2 21L10 27L10 30L0 28L-10 30L-10 27L-2 21L-3 7L-29 14L-29 10L-3 -5L-3 -18Q-3 -27 0 -30'));
  }
  ctx.restore();
  return true;
}
