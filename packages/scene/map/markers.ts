import type { CarState, RaceFrame } from '@stint/replay-core/types';
import { limit, Projection, radians, safeArea, type Bounds, type Point } from './camera';
import { cartographicDisplacements, type MapMarker } from './formation';
import type { MapDisplay } from './atlas';

export interface Marker extends Point {
  car: CarState;
  world: CarState;
  scale: number;
  angle: number;
  length: number;
  selected: boolean;
  truePoint: Point;
  label?: Bounds;
}

export interface FieldStyle {
  selected: string;
  scale: number;
  labels: boolean;
  visible: boolean;
  trajectoryVersion?: number | null;
}

const directions = [
  [1, -1],
  [-1, -1],
  [1, 1],
  [-1, 1],
  [1, 0],
  [-1, 0],
  [0, -1],
  [0, 1],
];

const inside = (r: Bounds, p: Point, d = 0) =>
  p.x >= r.left - d && p.x <= r.right + d && p.y >= r.top - d && p.y <= r.bottom + d;
const overlaps = (a: Bounds, b: Bounds) =>
  a.left < b.right + 4 && a.right + 4 > b.left && a.top < b.bottom + 4 && a.bottom + 4 > b.top;

export function hitTest(markers: readonly Marker[], point: Point): string | null {
  let nearest = Infinity;
  let hit: string | null = null;
  for (const m of markers) {
    if (m.label && inside(m.label, point, 2)) return m.car.driver.id;
    const dist = Math.hypot(point.x - m.x, point.y - m.y);
    if (dist < nearest && dist < 32) {
      nearest = dist;
      hit = m.car.driver.id;
    }
  }
  return hit;
}

export class MarkerLayout {
  private previous = new Map<string, number>();

  place(frame: RaceFrame, display: MapDisplay, style: FieldStyle) {
    const { width, height, view } = display;
    const projection = new Projection(view, display);
    const markers: Marker[] = [];
    const symbols: MapMarker[] = [];
    const small = width < 740 || height < 500;
    for (const car of frame.cars) {
      if (!car.visible || car.opacity <= 0.01) continue;
      const p = projection.project(car.mapX, car.mapZ);
      const { x, y, ppm } = p;
      if (!(ppm > 0) || x < -80 || x > width + 80 || y < -80 || y > height + 80) continue;
      const selected = car.driver.id === style.selected;
      const scale = (Math.max(5.5, ppm) / ppm) * style.scale;
      const world = {
        ...car,
        x: car.mapX,
        y: 0,
        z: car.mapZ,
        pitch: 0,
        roll: 0,
        wheelTravel: undefined,
        heading: car.mapHeading,
      };
      const angle = radians * (car.mapHeading - view.bearing);
      const yaw = car.mapHeading * radians;
      const right = projection.tangent(p, Math.cos(yaw), Math.sin(yaw));
      const forward = projection.tangent(p, Math.sin(yaw), -Math.cos(yaw));
      const lateral = (car as CarState & { lateralOffset?: number }).lateralOffset ?? 0;
      if (style.trajectoryVersion != null)
        symbols.push({
          id: car.driver.id,
          x,
          y,
          rightX: right.x,
          rightY: right.y,
          forwardX: forward.x,
          forwardY: forward.y,
          factor: scale,
          metersToPixels: ppm,
          hasExplicitLateral: lateral !== 0,
        });
      markers.push({
        car,
        world,
        x,
        y,
        truePoint: { x, y },
        scale,
        selected,
        angle,
        length: 5.25 * scale * ppm,
      });
    }
    const shifts = cartographicDisplacements(symbols);
    for (const m of markers) {
      const shift = shifts.get(m.car.driver.id);
      const offset = (m.car as CarState & { lateralOffset?: number }).lateralOffset ?? 0;
      if (offset) {
        const angle = m.car.mapHeading * radians;
        m.world.x += offset * m.scale * Math.cos(angle);
        m.world.z += offset * m.scale * Math.sin(angle);
        const p = projection.project(m.world.x, m.world.z);
        m.x = p.x;
        m.y = p.y;
      } else if (shift) {
        m.x += shift.dx;
        m.y += shift.dy;
        Object.assign(m.world, projection.unproject(m.x, m.y));
      }
    }
    if (!style.visible || !style.labels) return markers;
    const box = safeArea(display);
    const placed: Bounds[] = [];
    // Selection wins every conflict. Additional labels keep their last slot
    // whenever it is still free to avoid jitter coming out of turns.
    const ordered = [...markers].sort((a, b) => Number(b.selected) - Number(a.selected));
    for (const m of ordered) {
      if (!inside(box, m, 24)) continue;
      const id = m.car.driver.id;
      const halfW = small ? 18 : 27,
        halfH = small ? 9 : 10;
      const offset = Math.max(29 * style.scale, (m.length / 5.25) * 3.2);
      const old = this.previous.get(id);
      let best = -Infinity;
      let chosen = -1;
      for (let i = 0; i < directions.length; i++) {
        const [dx, dy] = directions[i];
        const cx = m.x + dx * (halfW + offset);
        const cy = m.y + dy * (halfH + offset);
        const rect = { left: cx - halfW, right: cx + halfW, top: cy - halfH, bottom: cy + halfH };
        if (
          rect.left < box.left ||
          rect.right > box.right ||
          rect.top < box.top ||
          rect.bottom > box.bottom ||
          placed.some((r) => overlaps(rect, r))
        )
          continue;
        const coversCar = markers.some((car) => inside(rect, car, car.length * 0.42));
        if (coversCar) continue;
        // Prefer positions normal to the tangent, with short leader lines.
        const normal = Math.abs(Math.cos(m.angle) * dx + Math.sin(m.angle) * dy);
        const score = (i === old ? 3 : 0) + normal - i / 7;
        if (score > best) {
          best = score;
          m.label = rect;
          chosen = i;
        }
      }
      if (m.label) {
        placed.push(m.label);
        this.previous.set(id, chosen);
      }
    }
    return markers;
  }
}

const tau = Math.PI * 2;
function label(ctx: CanvasRenderingContext2D, m: Marker) {
  if (!m.label) return;
  const { left, right, top, bottom } = m.label;
  const w = right - left,
    h = bottom - top,
    cy = (top + bottom) / 2;
  const compact = w < 40;
  const color = m.car.driver.color;
  ctx.beginPath();
  ctx.roundRect(left, top, w, h, 4);
  ctx.fillStyle = m.selected ? '#f9fbfc' : 'rgba(8,13,20,.94)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = m.selected ? '#fff' : '#ffffff30';
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(left + 2, top + 2, 3, h - 4, 1.5);
  ctx.fill();
  if (!compact) {
    ctx.fillStyle = m.selected ? '#26303b' : '#aab4c1';
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.fillText(String(m.car.position || '–'), left + 14, cy + 0.5);
  }
  ctx.font = compact ? '700 10px "Inter Variable", sans-serif' : '700 11px "Inter Variable", sans-serif';
  ctx.fillStyle = m.selected ? '#0a1119' : '#f2f6fa';
  ctx.fillText(m.car.driver.id, right - 15.5, cy + 0.5);
}

/** Canvas2D silhouette used while the shared fleet loads or WebGL is unavailable. */
function silhouette(ctx: CanvasRenderingContext2D, m: Marker, pitch: number) {
  ctx.save();
  ctx.translate(m.x, m.y);
  ctx.scale(1, Math.max(0.65, Math.cos(radians * pitch)));
  ctx.rotate(m.angle);
  ctx.scale(m.length / 26, m.length / 26);
  ctx.fillStyle = '#080b0f';
  ctx.fillRect(-5.5, -9, 11, 4.5);
  ctx.fillRect(-5.5, 5, 11, 5.5);
  ctx.fillStyle = m.car.driver.color;
  ctx.beginPath();
  ctx.moveTo(-1, -11);
  ctx.lineTo(1, -11);
  ctx.lineTo(2, -4);
  ctx.lineTo(3.5, -3);
  ctx.lineTo(3.5, 4);
  ctx.lineTo(1.5, 9);
  ctx.lineTo(1.5, 11);
  ctx.lineTo(-1.5, 11);
  ctx.lineTo(-1.5, 9);
  ctx.lineTo(-3.5, 4);
  ctx.lineTo(-3.5, -3);
  ctx.lineTo(-2, -4);
  ctx.closePath();
  ctx.fill();
  ctx.fillRect(-5, -13, 10, 2.5);
  ctx.fillRect(-4, 10, 8, 3);
  ctx.fillStyle = '#10161e';
  ctx.beginPath();
  ctx.ellipse(0, 0, 1.8, 2.75, 0, 0, tau);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(0, 0.5, 1.25, 0, tau);
  ctx.fill();
  ctx.restore();
}

export function paintMarkers(
  ctx: CanvasRenderingContext2D,
  markers: Marker[],
  display: MapDisplay,
  opacity: number,
  useModels: boolean,
) {
  ctx.save();
  ctx.setTransform(display.pixelRatio, 0, 0, display.pixelRatio, 0, 0);
  ctx.clearRect(0, 0, display.width, display.height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const m of markers) {
    const color = m.car.driver.color;
    ctx.globalAlpha = m.car.opacity;
    if (!useModels) silhouette(ctx, m, display.view.pitch);
    if (!opacity) continue;
    ctx.globalAlpha *= opacity;
    const size = Math.max(16, m.length * 0.63);
    if (m.selected) {
      ctx.beginPath();
      ctx.arc(m.x, m.y, size + 1.5, 0, tau);
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#06101899';
      ctx.stroke();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = color;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(m.x, m.y, size + 4.5, 0, tau);
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#ffffffa6';
      ctx.stroke();
    }
    if (m.label) {
      const { left, top, right, bottom } = m.label;
      const x = limit(m.x, left + 4, right - 4);
      const y = limit(m.y, top + 4, bottom - 4);
      const angle = Math.atan2(y - m.y, x - m.x);
      const radius = m.selected ? size + 2 : size * 0.62;
      ctx.beginPath();
      ctx.moveTo(m.x + Math.cos(angle) * radius, m.y + Math.sin(angle) * radius);
      ctx.lineTo(x, y);
      ctx.strokeStyle = '#0008';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.strokeStyle = m.selected ? '#fff' : '#ffffffa6';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  if (opacity)
    for (const marker of markers) {
      ctx.globalAlpha = marker.car.opacity * opacity;
      label(ctx, marker);
    }
  ctx.restore();
}
