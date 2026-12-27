import { BoxGeometry } from 'three';
import { surfaceFor } from '../../../packages/scene/terrain/schema';
import type { Part } from './glb';

/** Validate the actual upward-facing triangles, not the stale base-scene hash
 * retained in the film manifest. This mirrors Scripts/Film/contact_surface.py. */
export function verifyContact(parts: Pick<Part, 'name' | 'positions' | 'indices'>[], contact: Buffer) {
  const count = readCount(contact);
  let seen = 0;
  for (const p of parts) {
    const layer = surfaceFor(p.name);
    if (layer === undefined) continue;
    const v = p.positions;
    for (let i = 0; i < p.indices.length; i += 3) {
      const a = 3 * p.indices[i],
        b = 3 * p.indices[i + 1],
        c = 3 * p.indices[i + 2];
      const u0 = v[b] - v[a],
        u1 = v[b + 1] - v[a + 1],
        u2 = v[b + 2] - v[a + 2];
      const v0 = v[c] - v[a],
        v1 = v[c + 1] - v[a + 1],
        v2 = v[c + 2] - v[a + 2];
      const y = u2 * v0 - u0 * v2;
      if (Math.abs(y) <= 1e-8) continue;
      if (layer === 3 && y <= 0.4 * Math.hypot(u1 * v2 - u2 * v1, y, u0 * v1 - u1 * v0)) continue;
      const row = 16 + 40 * seen;
      if (seen >= count || contact.readUInt32LE(row + 36) !== layer) {
        throw Error('Contact layer mismatch at ' + p.name + ' triangle ' + seen);
      }
      for (let t = 0; t < 3; t++) {
        const j = p.indices[i + t] * 3;
        for (let axis = 0; axis < 3; axis++) {
          if (contact.readFloatLE(row + 12 * t + 4 * axis) !== v[j + axis]) {
            throw Error('Stale contact geometry at ' + p.name + ' triangle ' + seen);
          }
        }
      }
      seen++;
    }
  }
  if (seen !== count) throw Error('Incomplete driving surface');
}

function readCount(data: Buffer) {
  const count = data.readUInt32LE(8);
  if (
    data.toString('utf8', 0, 4) !== 'STRD' ||
    data.readUInt32LE(4) !== 1 ||
    data.length !== 16 + count * 40 ||
    !count
  )
    throw Error('Invalid survey contact data');
  return count;
}

/** Native signal records are Unreal centimeters and XYZ = east, south, up. */
export function readLights(data: Buffer): number[][] {
  if (![10, 40].includes(data.length / 28)) throw Error('Unexpected start light count');
  const lights: number[][] = [];
  for (let i = 0; i < data.length; i += 28) {
    const [x, z, y, nx, nz, ny, r] = Array.from({ length: 7 }, (_, k) => data.readFloatLE(i + k * 4));
    if (
      ![x, y, z, nx, ny, nz, r].every(Number.isFinite) ||
      Math.abs(Math.hypot(nx, ny, nz) - 1) > 0.01 ||
      r < 9 ||
      r > 22
    ) {
      throw Error('Invalid start lens');
    }
    lights.push([x / 100, y / 100, z / 100, nx, ny, nz, r / 100]);
  }
  return lights;
}

const surfaces = [
  ['Permanent_Track_Asphalt', 'M_AsphaltMain', [0.108, 0.112, 0.118]],
  ['Permanent_Track_Asphalt_Resurfaced', 'M_AsphaltResurfaced', [0.092, 0.097, 0.102]],
  ['Permanent_Track_PitLane', 'M_PitLane', [0.112, 0.116, 0.122]],
  ['Permanent_Track_Kerbs_A', 'M_KerbA', [1, 1, 1]],
] as const;

function createPart(name: string, material: string, color: number[], count: number, triangles: number): Part {
  return {
    name,
    material: { name: material, color, roughness: 0.84, metalness: 0 },
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    uv: new Float32Array(count * 2),
    indices: new Uint32Array(triangles * 3),
  };
}

interface SurveyLayout {
  startLine: { gridS: number; gridSlots: { frontS: number; lateralM: number }[] };
  pit: { widthM: number };
}

/** Position a support behind the surveyed LED faces, including Spa's four rows. */
function gantry(lights: number[][], roadWidth: number) {
  const [, , , nx, , nz] = lights[0];
  const average = (axis: number) => lights.reduce((n, row) => n + row[axis], 0) / lights.length;
  const x = average(0),
    y = average(1),
    z = average(2);
  const height = Math.max(...lights.map(row => Math.abs(row[1] - y) + row[6])) + 0.08;
  const length = Math.max(...lights.map(row => Math.hypot(row[0] - x, row[2] - z) + row[6])) + 0.08;
  const end = roadWidth * 0.5 + 1.25;
  const boxes = [
    [0, 0, length * 2, height * 2, 0.36],
    [0, height + 0.22, end * 2 + 0.3, 0.45, 0.38],
    ...[-1, 1].map(side => [side * end, -3, 0.28, 6 + height * 2, 0.38]),
  ];
  const box = new BoxGeometry();
  const p = createPart(
    'Temporary_Track_StartGantry',
    'M_Steel',
    [0.049, 0.056, 0.067],
    boxes.length * 24,
    boxes.length * 12,
  );
  const pos = box.attributes.position,
    normal = box.attributes.normal;
  boxes.forEach(([dx, dy, width, h, d], j) => {
    for (let i = 0; i < 24; i++) {
      const lateral = dx + pos.getX(i) * width,
        depth = -d * 0.5 - 0.025 + pos.getZ(i) * d;
      const offset = 3 * (24 * j + i);
      p.positions.set(
        [x + nz * lateral + nx * depth, y + dy + pos.getY(i) * h, z - nx * lateral + nz * depth],
        offset,
      );
      p.normals.set(
        [nz * normal.getX(i) + nx * normal.getZ(i), normal.getY(i), -nx * normal.getX(i) + nz * normal.getZ(i)],
        offset,
      );
    }
    for (let i = 0; i < 36; i++) p.indices[j * 36 + i] = box.index!.getX(i) + 24 * j;
  });
  box.dispose();
  return p;
}

/** A clean clone has the exact STRD track, pits and kerbs. Only surrounding
 * strips are inferred. Use the survey to assign UVs, never to move vertices. */
export function surveyParts(
  data: Buffer,
  road: Buffer,
  bank: Buffer,
  street: boolean,
  layout: SurveyLayout,
  pit: Buffer,
  lights: number[][],
): Part[] {
  const count = readCount(data);
  const result: Part[] = [];
  const buckets = new Map<number, number[]>();
  const cell = (x: number, z: number) => Math.floor(x / 32) * 65536 + Math.floor(z / 32);
  const stations = Array.from({ length: road.length / 20 }, (_, i) => {
    const a = i * 20,
      b = i * 12;
    const lx = road.readFloatLE(a),
      lz = road.readFloatLE(a + 4),
      rx = road.readFloatLE(a + 8),
      rz = road.readFloatLE(a + 12);
    const x = (lx + rx) / 2,
      z = (lz + rz) / 2,
      y = road.readFloatLE(a + 16);
    const width = Math.hypot(rx - lx, rz - lz);
    const k = cell(x, z);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(i);
    return {
      x,
      y,
      z,
      ly: bank.readFloatLE(b),
      ry: bank.readFloatLE(b + 4),
      nx: (rx - lx) / width,
      nz: (rz - lz) / width,
      width,
      s: 0,
    };
  });
  let length = 0;
  for (let i = 0; i < stations.length; i++) {
    const p = stations[i],
      q = stations[(i + 1) % stations.length];
    p.s = length;
    length += Math.hypot(p.x - q.x, p.z - q.z);
  }
  function nearest(x: number, y: number, z: number) {
    let best = stations[0],
      score = Infinity;
    const k = cell(x, z);
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        const ids = buckets.get(k + a * 65536 + b);
        if (!ids) continue;
        for (const i of ids) {
          const p = stations[i],
            d = (x - p.x) ** 2 + (y - p.y) ** 2 + (z - p.z) ** 2;
          if (d < score) {
            best = p;
            score = d;
          }
        }
      }
    }
    return best;
  }
  result.push(gantry(lights, nearest(lights[0][0], lights[0][1] - 6, lights[0][2]).width));

  // Grid stations refer to the unscaled, closed plan-view arc.
  function at(s: number, lateral: number) {
    const station = ((s % length) + length) % length;
    let i = 0;
    while (i + 1 < stations.length && stations[i + 1].s <= station) i++;
    const a = stations[i],
      b = stations[(i + 1) % stations.length];
    const mix = (l: number, r: number) => l + ((r - l) * (station - a.s)) / ((b.s || length) - a.s);
    const width = mix(a.width, b.width);
    const offset = Math.max(-width * 0.5, Math.min(width * 0.5, lateral));
    const y = mix(a.ly, b.ly) + (mix(a.ry, b.ry) - mix(a.ly, b.ly)) * (0.5 + offset / width);
    return [mix(a.x, b.x) + offset * mix(a.nx, b.nx), y + 0.016, mix(a.z, b.z) + offset * mix(a.nz, b.nz)];
  }
  const { gridS, gridSlots } = layout.startLine;
  const stripes = [[gridS - 0.14, gridS + 0.14, -30, 30]];
  for (const { frontS: s, lateralM: x } of gridSlots) {
    stripes.push([s - 0.1, s, x - 1.3, x + 1.3], [s - 1.1, s, x - 1.3, x - 1.18], [s - 1.1, s, x + 1.18, x + 1.3]);
  }
  const paint = createPart(
    'Permanent_Track_StartGrid',
    'M_StartGrid',
    [0.92, 0.92, 0.88],
    stripes.length * 4,
    stripes.length * 2,
  );
  stripes.forEach(([from, to, left, right], i) => {
    paint.positions.set([...at(from, left), ...at(from, right), ...at(to, left), ...at(to, right)], 12 * i);
    paint.normals.set([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 12 * i);
    const a = i * 4;
    paint.indices.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], 6 * i);
  });
  result.push(paint);
  // Keep the exact face and vertex order so the same verification works for both modes.
  let first = 0;
  while (first < count) {
    const kind = data.readUInt32LE(16 + first * 40 + 36);
    let end = first + 1;
    while (end < count && data.readUInt32LE(16 + end * 40 + 36) === kind) end++;
    const [name, mat, color] = surfaces[kind];
    const p = createPart(name, mat, [...color], (end - first) * 3, end - first);
    if (kind === 3) p.colors = new Float32Array(4 * (end - first) * 3);
    const v = p.positions;
    for (let j = first; j < end; j++) {
      const row = 16 + j * 40,
        a = (j - first) * 9;
      for (let k = 0; k < 9; k++) v[a + k] = data.readFloatLE(row + 4 * k);
      const ux = v[a + 3] - v[a],
        uy = v[a + 4] - v[a + 1],
        uz = v[a + 5] - v[a + 2];
      const vx = v[a + 6] - v[a],
        vy = v[a + 7] - v[a + 1],
        vz = v[a + 8] - v[a + 2];
      const nx = uy * vz - uz * vy,
        ny = uz * vx - ux * vz,
        nz = ux * vy - uy * vx,
        d = Math.hypot(nx, ny, nz);
      const m = nearest(v[a], v[a + 1], v[a + 2]);
      const red = Math.floor(m.s / 3) % 2;
      for (let k = 0; k < 3; k++) {
        const i = (j - first) * 3 + k;
        p.indices[i] = i;
        p.normals.set([nx / d, ny / d, nz / d], i * 3);
        const x = v[i * 3] - m.x,
          z = v[i * 3 + 2] - m.z;
        p.uv[i * 2] = 0.5 + (x * m.nx + z * m.nz) / m.width;
        p.uv[i * 2 + 1] = (m.s + x * m.nz - z * m.nx) * 0.14;
        p.colors?.set(red ? [0.72, 0.01, 0.013, 1] : [0.91, 0.91, 0.88, 1], i * 4);
      }
    }
    result.push(p);
    first = end;
  }

  const verge = street ? 2.6 : 9;
  const groundLevel = Math.min(...stations.map(s => s.y)) - 3;
  function pitOpening(side: number) {
    return stations.map(row => {
      const d = side * (row.width * 0.5 + verge);
      const x = row.x + d * row.nx,
        z = row.z + d * row.nz;
      const radius = layout.pit.widthM / 2 + 4;
      for (let i = 0; i < pit.length; i += 16) {
        if (
          Math.abs(row.y - pit.readFloatLE(i + 4)) < 3 &&
          (x - pit.readFloatLE(i)) ** 2 + (z - pit.readFloatLE(i + 8)) ** 2 < radius * radius
        )
          return true;
      }
      return false;
    });
  }
  function ribbon(
    name: string,
    mat: string,
    color: number[],
    side: number,
    inner: number,
    outer: number,
    y0: number,
    y1: number,
    omit?: boolean[],
  ) {
    const n = stations.length;
    const p = createPart(name, mat, color, (n + 1) * 2, n * 2);
    let indices = 0;
    for (let i = 0; i <= n; i++) {
      const row = stations[i % n];
      for (let j = 0; j < 2; j++) {
        const v = i * 2 + j;
        const distance = side * (row.width * 0.5 + (j ? outer : inner));
        const y = name === 'Land_Survey' && j ? groundLevel : (side === 1 ? row.ry : row.ly) + (j ? y1 : y0);
        p.positions.set([row.x + row.nx * distance, y, row.z + row.nz * distance], v * 3);
        p.normals.set(inner === outer ? [-side * row.nx, 0, -side * row.nz] : [0, 1, 0], v * 3);
        p.uv.set([(i === n ? length : row.s) / 5, mat === 'M_Shoulder' ? Number(!street) : j], v * 2);
      }
      if (i < n && !omit?.[i] && !omit?.[(i + 1) % n]) {
        const a = i * 2;
        p.indices.set(
          side > 0 ? [a, a + 1, a + 2, a + 2, a + 1, a + 3] : [a, a + 2, a + 1, a + 2, a + 3, a + 1],
          indices,
        );
        indices += 6;
      }
    }
    p.indices = p.indices.subarray(0, indices);
    result.push(p);
  }
  for (const side of [-1, 1]) {
    const gaps = pitOpening(side);
    ribbon('Permanent_Track_WhiteLines', 'M_WhiteLine', [0.94, 0.94, 0.91], side, -0.3, -0.13, 0.012, 0.012);
    ribbon('Shoulder_Survey', 'M_Shoulder', [1, 1, 1], side, -0.03, verge + 1, -0.025, -0.1);
    ribbon(
      'Land_Survey',
      'M_Verge',
      street ? [0.23, 0.225, 0.21] : [0.085, 0.158, 0.055],
      side,
      verge,
      50,
      -0.12,
      -2,
    );
    ribbon(
      'Temporary_Track_Barriers_Concrete',
      'M_ConcreteBarrier',
      [0.45, 0.46, 0.47],
      side,
      verge,
      verge,
      -0.2,
      1,
      gaps,
    );
    ribbon('Temporary_Track_CatchFences', 'M_CatchFence', [0.42, 0.44, 0.46], side, verge, verge, 1, 3.46, gaps);
  }
  return result;
}
