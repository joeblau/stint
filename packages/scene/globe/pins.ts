import type { Circuit } from '@stint/replay-core/types';
import { basis, location, unit, type Location } from './geodesy';
import { MAX_ZOOM, projectGlobePoint, type Frame } from './view';

export const cityName = (c: Circuit) => (
  ({ interlagos: 'São Paulo', yasmarina: 'Abu Dhabi', spafrancorchamps: 'Spa' } as Record<string, string>)[c.id] ?? c.city
);

export function pinSignature(races: Circuit[], indices: Map<string, number>, selected: Circuit | null, complete: boolean) {
  let mask = complete ? 1n << 63n : 0n;
  for (const race of races) mask |= 1n << BigInt(indices.get(race.id)!);
  if (selected) mask |= BigInt(indices.get(selected.id) ?? 0) << 44n | 1n << 62n;
  return mask;
}

export const clusterDistance = (distance: number) => Math.max(300_000, distance * .22);

export function flightCenter(circuits: Circuit[]): Location {
  return location(circuits.reduce((center, c) => {
    const p = unit(c);
    return { x: center.x + p.x, y: center.y + p.y, z: center.z + p.z };
  }, { x: 0, y: 0, z: 0 }));
}

interface Box { x: number; y: number; w: number; h: number }
export interface Pin {
  x: number;
  y: number;
  races: Circuit[];
  label?: Box;
  anchor?: { x: number; y: number };
}
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w &&
  a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Cluster points before laying out type. The featured marker stays at its exact
 * surveyed coordinates. Its neighbors become a separate, tappable cluster.
 */
export function pins(frame: Frame, circuits: Circuit[], selected: Circuit | null, labelWidth: (name: string) => number) {
  if (frame.distance <= 10_000) return [];
  const { cx, cy, top, bottom, left, right } = frame;
  const halfLength = frame.jet ? 24 + 9 * frame.jet.altitude : 0;
  const jetX = cx - Math.sin(frame.jet?.heading ?? 0) * halfLength;
  const jetY = cy + Math.cos(frame.jet?.heading ?? 0) * halfLength;
  const { rotate } = basis(frame);
  const groups: Pin[] = [];
  const project = (point: Location) => {
    const globe = projectGlobePoint(frame, unit(point), rotate);
    return globe && frame.mapPoint ? frame.mapPoint(point, globe) : globe;
  };
  const ordered = selected ? [selected, ...circuits.filter(c => c.id !== selected.id)] : circuits;
  for (const race of ordered) {
    const p = project(race);
    if (!p) continue;
    const { x, y } = p;
    if (x < left + 7 || x > right - 7 || y < top + 4 || y > bottom - 4) continue;
    if (frame.jet && Math.hypot(x - jetX, y - jetY) < 43) continue;
    const near = groups.find(g => Math.hypot(g.x - x, g.y - y) < 36);
    if (near) near.races.push(race);
    else groups.push({ x, y, races: [race] });
  }
  // Separate the selected pin from its neighbors, and always split clusters
  // at maximum zoom (e.g. Imola and Mugello on a compact phone).
  function placeBeside(active: Pin, nearby: Circuit[]) {
    const anchor = project(flightCenter(nearby)) ?? active;
    const start = Math.atan2(anchor.y - active.y, anchor.x - active.x);
    for (let i = 0; i < 48; i++) {
      const a = start + (i % 2 ? 1 : -1) * Math.ceil((i % 16) / 2) * Math.PI / 8;
      const r = 36 + Math.floor(i / 16) * 19;
      const x = active.x + Math.cos(a) * r, y = active.y + Math.sin(a) * r;
      if (x < left + 12 || x > right - 12 || y < top + 12 || y > bottom - 12) continue;
      if (groups.some(g => Math.hypot(g.x - x, g.y - y) < 36)) continue;
      if (frame.jet && Math.hypot(x - jetX, y - jetY) < 43) continue;
      groups.push({ x, y, races: nearby, anchor });
      return;
    }
    active.races.push(...nearby);
  }
  for (const pin of groups.slice()) {
    if (pin.races.length === 1) continue;
    if (frame.zoom >= MAX_ZOOM) {
      for (const neighbor of pin.races.splice(1)) placeBeside(pin, [neighbor]);
    } else if (pin.races[0].id === selected?.id) {
      placeBeside(pin, pin.races.splice(1));
    }
  }
  const covered: Box[] = groups.map(({ x, y }) => ({ x: x - 16, y: y - 16, w: 32, h: 32 }));
  if (frame.jet) covered.push({ x: jetX - 43, y: jetY - 43, w: 86, h: 86 });
  for (const group of groups) {
    const { x, y, races } = group;
    const active = races[0].id === selected?.id;
    if (!active && races.length > 1) continue;
    const w = Math.ceil(labelWidth(pinLabel(group))) + 10;
    const h = 15;
    const candidates = [[18, -h / 2], [-w - 18, -h / 2], [-w / 2, 18], [-w / 2, -h - 18]];
    // Keep the featured title legible even when every European round and
    // historical circuit is present at overview scale.
    if (active) {
      for (const d of [40, 62, 84]) {
        for (const ax of [d, -w - d, -w / 2]) {
          for (const ay of [d, -h - d, -h / 2]) candidates.push([ax, ay]);
        }
      }
    }
    for (const [a, b] of candidates) {
      const label = { x: x + a, y: y + b, w, h };
      if (label.x < left + 4 || label.x + w > right - 4 || label.y < top + 4 || label.y + h > bottom - 4) continue;
      if (covered.some(box => overlaps(label, box))) continue;
      covered.push({ x: label.x - 3, y: label.y - 3, w: w + 6, h: h + 6 });
      group.label = label;
      break;
    }
  }
  return groups;
}

export function pinLabel(group: Pin) {
  return cityName(group.races[0]) + (group.races.length > 1 ? ' +' + (group.races.length - 1) : '');
}
