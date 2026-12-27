import { limit } from './camera';

export interface MapMarker {
  id: string;
  x: number;
  y: number;
  rightX: number;
  rightY: number;
  forwardX: number;
  forwardY: number;
  metersToPixels: number;
  factor: number;
  hasExplicitLateral?: boolean;
}
const smooth = (x: number) => {
  const t = limit(x, 0, 1);
  return t * t * (3 - 2 * t);
};

/** Port of RaceFormation.cartographicDisplacements. These offsets are display-only. */
export function cartographicDisplacements(markers: MapMarker[]) {
  const rows = markers.flatMap((m) => {
    const r = Math.hypot(m.rightX, m.rightY),
      f = Math.hypot(m.forwardX, m.forwardY);
    if (m.hasExplicitLateral || m.factor <= 1.05 || m.metersToPixels <= 0 || r <= 1e-6 || f <= 1e-6)
      return [];
    return [
      {
        ...m,
        rx: m.rightX / r,
        ry: m.rightY / r,
        fx: m.forwardX / f,
        fy: m.forwardY / f,
        unit: m.metersToPixels * m.factor,
        offset: 0,
      },
    ];
  });
  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      const minAlong = 5.8 * a.unit,
        minAcross = 2.45 * a.unit;
      const blend = smooth((a.factor - 1.05) / 0.45);
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        if (a.fx * b.fx + a.fy * b.fy < 0.35) continue;
        const dx = b.x - a.x + b.rx * b.offset - a.rx * a.offset;
        const dy = b.y - a.y + b.ry * b.offset - a.ry * a.offset;
        const along = Math.abs(dx * a.fx + dy * a.fy);
        const across = dx * a.rx + dy * a.ry;
        const overlap = smooth((minAlong - along) / Math.max(0.001, minAlong * 0.45));
        const needed = (minAcross - Math.abs(across)) * overlap * blend;
        if (needed <= 0.05) continue;
        const raw = (b.x - a.x) * a.rx + (b.y - a.y) * a.ry;
        const sign =
          Math.abs(raw) > 0.05
            ? Math.sign(raw)
            : Math.abs(across) > 0.05
              ? Math.sign(across)
              : a.id < b.id
                ? 1
                : -1;
        a.offset -= (sign * needed) / 2;
        b.offset += (sign * needed) / 2;
        moved = true;
      }
    }
    if (!moved) break;
  }
  const shifts = new Map<string, { dx: number; dy: number }>();
  for (const row of rows) {
    if (Math.abs(row.offset) <= 0.01) continue;
    const distance = limit(row.offset, -4.2 * row.unit, 4.2 * row.unit);
    shifts.set(row.id, { dx: row.rx * distance, dy: row.ry * distance });
  }
  return shifts;
}
