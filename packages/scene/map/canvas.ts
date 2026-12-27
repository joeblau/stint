import { sectorColors, type CircuitEdgeDocument } from './document';
import { sampleRoad } from '@stint/replay-core/road';
import type { Track } from '@stint/replay-core/types';
import { Projection, radians, type Point, type Shape } from './camera';
import { surface, type Coordinate, type Station } from './surface';
import { verifiedImage, day, night, landKeys, lineKeys, widths, type Atlas, type MapDisplay } from './atlas';

export function sizeCanvas(canvas: HTMLCanvasElement, { width, height }: Shape, ratio: number) {
  const w = Math.round(width * ratio),
    h = Math.round(height * ratio);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
}

// Clip closed survey rings against a plane just below the visible ground.
// Dropping vertices behind the eye would connect unrelated road borders.
export function tracePath(
  ctx: Pick<CanvasRenderingContext2D, 'moveTo' | 'lineTo' | 'closePath'>,
  points: Coordinate[],
  view: Projection,
  closed = false,
) {
  const near = 0.2 / view.view.ppm;
  let previous: Coordinate | undefined;
  let depth = 0;
  let drawing = false;
  for (const point of points) {
    const p = view.project(point[0], point[1]);
    const q = 1 / p.ppm;
    if (previous && (depth >= near) !== (q >= near)) {
      const t = (near - depth) / (q - depth);
      const cut = view.project(
        previous[0] + t * (point[0] - previous[0]),
        previous[1] + t * (point[1] - previous[1]),
      );
      if (drawing) ctx.lineTo(cut.x, cut.y);
      else ctx.moveTo(cut.x, cut.y);
      drawing = closed || q >= near;
    }
    if (q >= near) {
      if (drawing) ctx.lineTo(p.x, p.y);
      else ctx.moveTo(p.x, p.y);
      drawing = true;
    }
    previous = point;
    depth = q;
  }
  if (closed) ctx.closePath();
}

function paletteAt(daylight: number) {
  if (daylight === 0 || daylight === 1) return daylight ? day : night;
  const palette = { ...night };
  for (const key of Object.keys(palette) as (keyof typeof day)[]) {
    const channels = [1, 3, 5].map(i => {
      const a = parseInt(night[key].slice(i, i + 2), 16);
      const b = parseInt(day[key].slice(i, i + 2), 16);
      return Math.round(a + (b - a) * daylight);
    });
    palette[key] = 'rgb(' + channels.join(',') + ')';
  }
  return palette;
}

function base(ctx: CanvasRenderingContext2D, p: Projection, atlas: Atlas | null, display: MapDisplay) {
  const palette = paletteAt(display.daylight);
  ctx.fillStyle = palette.base;
  ctx.fillRect(0, 0, display.width, display.height);
  if (atlas) {
    ctx.globalAlpha = 0.87;
    for (const key of landKeys) {
      ctx.fillStyle = palette[key];
      ctx.beginPath();
      for (const rings of atlas[key]) for (const ring of rings) tracePath(ctx, ring, p, true);
      ctx.fill('evenodd');
      if (key === 'water') {
        ctx.lineWidth = 1;
        ctx.strokeStyle = palette.shore;
        ctx.stroke();
      }
    }
  }
  ctx.strokeStyle = palette.grid;
  ctx.globalAlpha = atlas ? 0.17 : 0.42;
  ctx.lineWidth = 1;
  ctx.beginPath();
  // Draw a square graticule in survey meters for pan and scale reference.
  const corners = [
    p.unproject(0, 0),
    p.unproject(0, display.height),
    p.unproject(display.width, 0),
    p.unproject(display.width, display.height),
  ];
  const xs = corners.map((t) => t.x),
    zs = corners.map((t) => t.z);
  const loX = Math.max(-5000, Math.min(...xs)),
    hiX = Math.min(5000, Math.max(...xs));
  const loZ = Math.max(-5000, Math.min(...zs)),
    hiZ = Math.min(5000, Math.max(...zs));
  const step = 250;
  for (let i = Math.ceil(loX / step); loZ <= hiZ && i * step <= hiX; i++)
    tracePath(
      ctx,
      [
        [i * step, loZ],
        [i * step, hiZ],
      ],
      p,
    );
  for (let i = Math.ceil(loZ / step); loX <= hiX && i * step <= hiZ; i++)
    tracePath(
      ctx,
      [
        [loX, i * step],
        [hiX, i * step],
      ],
      p,
    );
  ctx.stroke();
  ctx.globalAlpha = 1;
  if (!atlas) return;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const key of lineKeys) {
    const [px, meters] = widths[key];
    const width = Math.max(px, meters * display.view.ppm);
    ctx.beginPath();
    for (const route of atlas[key]) tracePath(ctx, route, p);
    if (key === 'streets' || key === 'avenues') {
      ctx.lineWidth = width + 1.6;
      ctx.strokeStyle = palette.border;
      ctx.stroke();
    }
    ctx.lineWidth = width;
    ctx.strokeStyle = palette[key];
    if (key === 'rail') ctx.setLineDash([2 * width, 2 * width]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.lineCap = 'butt';
  if (display.satellite) return;
  ctx.fillStyle = palette.buildings;
  ctx.strokeStyle = palette.roofs;
  ctx.lineWidth = 0.65;
  ctx.beginPath();
  for (const building of atlas.buildings) for (const ring of building.rings) tracePath(ctx, ring, p, true);
  ctx.fill('evenodd');
  ctx.stroke();
}

function quad(path: Path2D, a: Point, b: Point, c: Point, d: Point) {
  path.moveTo(a.x, a.y);
  path.lineTo(b.x, b.y);
  path.lineTo(c.x, c.y);
  path.lineTo(d.x, d.y);
  path.closePath();
}

/** Used for the pit and for unknown or corrupt surveys. */
function drawStrip(
  ctx: CanvasRenderingContext2D,
  view: Projection,
  display: MapDisplay,
  rows: Station[],
  pit: boolean,
) {
  const ppm = display.view.ppm;
  const road = new Path2D();
  const edge = new Path2D();
  const dashes = new Path2D();
  const sides = (row: Station) => {
    const offset = (d: number) => view.project(row.x + row.rx * d, row.z + row.rz * d);
    const half = pit ? Math.max(row.halfWidth, 1.5 / ppm) : 6;
    return {
      left: offset(-half),
      right: offset(half),
      a: offset(0.2 - half),
      b: offset(half - 0.2),
      pit: pit && ppm > 1.8 ? { l: offset(-0.08), r: offset(0.08) } : null,
    };
  };
  let prev: ReturnType<typeof sides> | null = null;
  for (const row of rows) {
    const point = view.project(row.x, row.z);
    const margin = Math.max(100, (row.halfWidth + 12) * point.ppm);
    if (point.ppm <= 0 || point.x < -margin || point.y < -margin ||
        point.x > display.width + margin || point.y > display.height + margin) {
      prev = null;
      continue;
    }
    const p = sides(row);
    if (prev) {
      quad(edge, prev.left, prev.right, p.right, p.left);
      quad(road, prev.a, prev.b, p.b, p.a);
      if (p.pit && prev.pit && row.s % 7 < 3.5) quad(dashes, prev.pit.l, prev.pit.r, p.pit.r, p.pit.l);
    }
    prev = p;
  }
  ctx.fillStyle = pit ? '#F2F2F2' : '#DEDEDE';
  ctx.fill(edge);
  ctx.fillStyle = pit ? '#292929' : '#303030';
  ctx.fill(road);
  if (pit) {
    ctx.fillStyle = '#F2F2F2';
    ctx.fill(dashes);
  }
}

function drawRoad(
  ctx: CanvasRenderingContext2D,
  track: Track,
  view: Projection,
  display: MapDisplay,
  paths: CircuitEdgeDocument | null,
) {
  const survey = surface(track);
  if (paths?.polygons.length) {
    const value = Math.round(48 * (0.84 + 0.16 * display.daylight) * (1 - 0.2 * display.wetness));
    ctx.fillStyle = 'rgb(' + [value, value, value].join(',') + ')';
    for (const polygon of paths.polygons) {
      ctx.beginPath();
      for (const ring of polygon) tracePath(ctx, ring, view, true);
      ctx.fill('evenodd');
    }
  } else drawStrip(ctx, view, display, survey.course, false);
  if (survey.pit.length) drawStrip(ctx, view, display, survey.pit, true);
  if (paths) {
    for (const edge of paths.lines) {
      const width = edge.strokePixels / display.pixelRatio;
      ctx.lineWidth = width;
      ctx.beginPath();
      tracePath(ctx, edge.points, view);
      ctx.strokeStyle = sectorColors[edge.sector - 1] ?? '#F2F2F2';
      ctx.stroke();
      if (edge.kind === 'kerb') {
        ctx.setLineDash([2 * width, 2 * width]);
        ctx.strokeStyle = '#E62121';
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }
  const ppm = display.view.ppm;
  ctx.fillStyle = '#edf3f6';
  if (ppm > 1.8) {
    ctx.beginPath();
    for (const box of survey.boxes) tracePath(ctx, box, view, true);
    ctx.fill();
  }
  for (const slot of new Set([track.gridS, track.timingS])) {
    const p = sampleRoad(track, slot);
    const cos = Math.cos(p.heading * radians),
      sin = Math.sin(p.heading * radians);
    const position = (d: number, u: number) => view.project(p.x + cos * d - sin * u, p.z + sin * d + cos * u);
    if (view.project(p.x, p.z).ppm <= 0) continue;
    const a = Math.max(p.halfWidth, 7.6 / ppm);
    const checker = slot === track.timingS && ppm > 1.8;
    const b = checker ? 0.63 : Math.max(1 / ppm, 0.3);
    ctx.fillStyle = '#F2F2F2';
    const mark = new Path2D();
    quad(mark, position(-a, -b), position(a, -b), position(a, b), position(-a, b));
    ctx.fill(mark);
    if (checker) {
      const checks = new Path2D();
      for (let i = Math.floor(-a / b); i * b < a; i++) {
        const x0 = Math.max(-a, i * b), x1 = Math.min(a, (i + 1) * b);
        const z = i % 2 ? -b : b;
        quad(checks, position(x0, 0), position(x1, 0), position(x1, z), position(x0, z));
      }
      ctx.fillStyle = '#111111';
      ctx.fill(checks);
    }
  }
}

/** A flat view uses one affine image transform. Under pitch each horizontal
 * scanline still maps linearly, so narrow strips can follow the perspective
 * without distorting the car locations or requiring a WebGL context. */
function aerialView(
  ctx: CanvasRenderingContext2D,
  display: MapDisplay,
  p: Projection,
  image: HTMLImageElement,
  bounds: NonNullable<Atlas['ortho']>,
) {
  const { x0, z0, x1, z1 } = bounds;
  const { width, height } = display;
  const step = display.view.pitch ? 3 : height;
  const unit = (x: number, y: number) => {
    const ground = p.unproject(x, y);
    return { x: (ground.x - x0) / (x1 - x0), y: (ground.z - z0) / (z1 - z0) };
  };
  for (let y = 0; y < height; y += step) {
    const mid = y + step / 2;
    const a = unit(0, mid),
      b = unit(width, mid);
    const c = unit(width / 2, y),
      d = unit(width / 2, y + step);
    const dx = (b.x - a.x) / width,
      dy = (b.y - a.y) / width;
    const vx = (d.x - c.x) / step,
      vy = (d.y - c.y) / step;
    const det = dx * vy - vx * dy;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y, width, step);
    ctx.clip();
    ctx.translate(0, mid);
    ctx.transform(vy / det, -dy / det, -vx / det, dx / det, 0, 0);
    ctx.globalAlpha = 0.56 + 0.26 * display.daylight;
    ctx.drawImage(image, -a.x, -a.y, 1, 1);
    ctx.restore();
  }
}

/** The fallback owns a static background canvas independent of the moving field. */
export function createCanvasMap(
  canvas: HTMLCanvasElement,
  track: Track,
  invalidate: () => void,
  availability?: (value: boolean) => void,
) {
  const ctx = canvas.getContext('2d', { alpha: false })!;
  let previous: MapDisplay | null = null;
  let lastAtlas: Atlas | null = null;
  let lastPaths: CircuitEdgeDocument | null = null;
  let aerial: HTMLImageElement | undefined;
  const life = new AbortController();
  let source: string | undefined;
  return {
    draw(display: MapDisplay, atlas: Atlas | null, paths: CircuitEdgeDocument | null = null) {
      if (
        previous?.view === display.view &&
        previous.pixelRatio === display.pixelRatio &&
        previous.daylight === display.daylight &&
        previous.wetness === display.wetness &&
        lastPaths === paths &&
        previous.satellite === display.satellite &&
        previous.width === display.width &&
        previous.height === display.height &&
        lastAtlas === atlas
      )
        return;
      previous = display;
      lastAtlas = atlas;
      lastPaths = paths;
      sizeCanvas(canvas, display, display.pixelRatio);
      ctx.setTransform(display.pixelRatio, 0, 0, display.pixelRatio, 0, 0);
      const p = new Projection(display.view, display);
      base(ctx, p, atlas, display);
      if (display.satellite && atlas?.ortho) {
        if (!aerial) {
          aerial = new Image();
          aerial.onerror = () => availability?.(false);
          aerial.onload = () => {
            availability?.(true);
            previous = null;
            invalidate();
          };
          void verifiedImage(track, atlas.ortho, life.signal)
            .then((blob) => {
              if (life.signal.aborted || !aerial) return;
              source = URL.createObjectURL(blob);
              aerial.src = source;
            })
            .catch(() => {
              if (!life.signal.aborted) availability?.(false);
            });
        }
        if (aerial.complete && aerial.naturalWidth) {
          aerialView(ctx, display, p, aerial, atlas.ortho);
        }
      }
      drawRoad(ctx, track, p, display, paths);
    },
    dispose() {
      life.abort();
      if (source) URL.revokeObjectURL(source);
      if (aerial) {
        aerial.onerror = aerial.onload = null;
        aerial.removeAttribute('src');
      }
      canvas.width = canvas.height = 1;
    },
  };
}
