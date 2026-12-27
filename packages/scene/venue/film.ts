import { grid } from '@stint/replay-core/catalog';
import { modelAliases } from '@stint/replay-core/grid';
import { sampleRoad } from '@stint/replay-core/road';
import type { CarState, Film, Replay, Track, Vec3 } from '@stint/replay-core/types';
import { filmStart } from './edits';
import { clamp, roadFor, type MiamiRoad, type Point } from './road';

const titles: Record<string, string> = {
  melbourne: 'Albert Park',
  shanghai: 'Shanghai',
  suzuka: 'Suzuka Esses',
  miami: 'Miami Gardens',
  montreal: 'Île Notre-Dame',
  monaco: 'Monte Carlo',
  barcelona: 'Catalunya',
  spielberg: 'Spielberg',
  silverstone: 'Silverstone',
  spafrancorchamps: 'Eau Rouge',
  budapest: 'Hungaroring',
  zandvoort: 'North Sea',
  monza: 'Monza',
  madrid: 'Madrid',
  baku: 'Baku',
  sepang: 'Sepang',
  singapore: 'Marina Bay',
  austin: 'Austin',
  mexicocity: 'Mexico City',
  interlagos: 'Interlagos',
  lasvegas: 'Las Vegas',
  lusail: 'Lusail',
  yasmarina: 'Yas Marina',
};
export const filmTitle = (id: string) => titles[id] ?? 'Circuit film';
const masts: Record<string, [time: number, side: number, height: number]> = {
  monaco: [21.5, 1, 6],
  montreal: [21.5, 1, 13],
  austin: [21.5, 1, 13],
  shanghai: [22, -1, 9],
  suzuka: [22, -1, 6],
  baku: [21.75, -1, 13],
  barcelona: [21.75, -1, 17],
  monza: [21.375, -1.6, 20],
  madrid: [21.375, -1.6, 20],
  zandvoort: [22, 1, 6],
  sepang: [21.5, -1, 6],
  singapore: [21.5, -1, 9],
};
const tuple = (p: Point): Vec3 => [p.x, p.y, p.z];
const rad = Math.PI / 180;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const yieldToInput = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export const FILM_DURATION = 30;

export function isValidFilmWindow(start: number, firstPlaybackTime: number, duration: number) {
  return (
    Number.isFinite(start) &&
    Number.isFinite(firstPlaybackTime) &&
    Number.isFinite(duration) &&
    start >= firstPlaybackTime &&
    start + FILM_DURATION <= duration
  );
}

/** No renderer dependency. Sample on an absolute grid and yield between small
 * batches so a superseding navigation can cancel before opening another chunk. */
export async function planCircuitFilm(
  track: Track,
  replay: Replay,
  signal?: AbortSignal,
): Promise<Film | undefined> {
  signal?.throwIfAborted();
  if (replay.film) {
    return isValidFilmWindow(replay.film.start, replay.firstPlaybackTime, replay.duration) ? replay.film : undefined;
  }
  if (!isValidFilmWindow(replay.firstPlaybackTime, replay.firstPlaybackTime, replay.duration) || !titles[track.id]) return;
  const revision = replay.revision;
  const ids = replay.drivers.map((driver) => driver.id);
  if (
    track.id === 'spafrancorchamps' &&
    ids.includes('NOR') &&
    isValidFilmWindow(14, replay.firstPlaybackTime, replay.duration)
  )
    return {
      title: filmTitle(track.id),
      start: 14,
      hero: 'NOR',
      omitted: ['LEC', 'HAM', 'BEA', 'LIN', 'ALB', 'HUL', 'SAI'],
      firstEye: [-116.656, 41.649, -1021.823],
      secondEye: [581.83, 94.86, 312.97],
      longLens: 9.6,
      broadcast: false,
      orbit: 0,
      ceiling: track.ceiling ?? 0,
    };
  const aliases = modelAliases(replay.drivers);
  const eligible = new Set(grid.filter((d) => !aliases[d.id]).map((d) => d.id));
  if (!ids.some((id) => eligible.has(id))) return;
  await yieldToInput();
  signal?.throwIfAborted();
  if (revision !== replay.revision) return;
  const road = roadFor(track);
  let best: Film | undefined;
  const preferred = filmStart(track.id);
  const starts = new Set([0, -10, 10, -20, 20, -30, 35, 55, 75, 100].map((offset) => preferred + offset));
  starts.add(replay.firstPlaybackTime);
  for (const start of starts) {
    if (!isValidFilmWindow(start, replay.firstPlaybackTime, replay.duration)) continue;
    const candidate = await evaluate(road, replay, ids, eligible, start, signal);
    signal?.throwIfAborted();
    if (revision !== replay.revision) return;
    if (!candidate) continue;
    if (!best || candidate.omitted.length < best.omitted.length) best = candidate;
    if (ids.length - candidate.omitted.length >= Math.min(5, ids.length)) break;
  }
  return best;
}

async function evaluate(
  road: MiamiRoad,
  replay: Replay,
  ids: string[],
  eligible: Set<string>,
  start: number,
  signal?: AbortSignal,
) {
  const { track } = road;
  const revision = replay.revision;
  const valid = new Set(ids);
  const traffic = new Map(ids.map((id) => [id, 0]));
  const conflicts = new Map(ids.map((id) => [id, new Set<string>()]));
  // Retain only the frames used by the fixed towers and the orbital cut.
  // Consecutive motion checks need one additional frame, even on long imports.
  const height = road.street ? 5.6 : 7.8;
  const [time, side, h] = masts[track.id] ?? [22, -1, height];
  const fixed = new Set([3, 3.75, 4, 4.25, 4.75, 4.875, 5.125, 5.5, 19, 20, 21, 21.25, time].map((t) => t * 8));
  const samples = new Map<number, Map<string, CarState>>();
  let previous: Map<string, CarState> | undefined;
  let deadline = performance.now() + 8;
  for (let tick = 0; tick <= 240; tick++) {
    if (performance.now() >= deadline) {
      await yieldToInput();
      deadline = performance.now() + 8;
    }
    signal?.throwIfAborted();
    if (revision !== replay.revision) return;
    const time = start + tick / 8;
    let frame = replay.sample(time);
    if (!frame) {
      await replay.ensure(time);
      signal?.throwIfAborted();
      if (revision !== replay.revision) return;
      frame = replay.sample(time);
      if (!frame) return;
    }
    const row = new Map<string, CarState>();
    for (const car of frame.cars) row.set(car.driver.id, car);
    if (fixed.has(tick)) samples.set(tick, row);
    for (const id of ids) {
      const car = row.get(id);
      const v = (car?.speedKPH ?? 0) / 3.6;
      if (
        !car ||
        !car.visible ||
        time < (replay.delayedStarters?.[id] ?? 0) ||
        car.onCircuit === false ||
        car.inPit ||
        v <= 2
      ) {
        valid.delete(id);
        continue;
      }
      const last = previous?.get(id);
      const yaw = car.heading * rad,
        x = Math.sin(yaw),
        z = -Math.cos(yaw);
      if (last) {
        const h = last.heading * rad,
          d = distance(car, last);
        if (
          !Number.isFinite(d) ||
          d > Math.max(15, (v + (last.speedKPH ?? 0) / 3.6) / 8 + 3) ||
          (car.x - last.x) * Math.sin(h) - (car.z - last.z) * Math.cos(h) < -2 ||
          Math.cos(yaw - h) < 0.75
        )
          valid.delete(id);
      }
      for (const other of frame.cars) {
        if (other === car || other.onCircuit === false || !other.visible) continue;
        const dx = other.x - car.x,
          dy = other.y - car.y,
          dz = other.z - car.z;
        if (dx * dx + dy * dy + dz * dz >= 6400) continue;
        const ahead = dx * x + dz * z,
          lateral = Math.abs(dz * x - dx * z);
        if (Math.abs(ahead) < 4.9 && lateral < 1.85 && Math.abs(dy) < 1.8) {
          conflicts.get(id)!.add(other.driver.id);
          conflicts.get(other.driver.id)?.add(id);
        }
        if (ahead > 6 && ahead < 50 && lateral < 9) traffic.set(id, traffic.get(id)! + 1);
      }
    }
    if (!valid.size) return;
    previous = row;
  }
  const score = (id: string) => traffic.get(id)! - 100 * conflicts.get(id)!.size;
  const order = [...valid].sort((a, b) => score(b) - score(a) || (a < b ? -1 : a > b ? 1 : 0));
  const hero = order.find((id) => eligible.has(id));
  if (!hero) return;
  const field = new Set([hero]);
  for (const id of order) if (![...field].some((other) => conflicts.get(id)!.has(other))) field.add(id);

  const at = (t: number) => samples.get(t * 8)!.get(hero)!;
  const tower = (t: number, side: number, height: number) => {
    const s = sampleRoad(track, at(t).s);
    const p = track.points[s.index],
      shift = side * Math.max(2, p.halfWidth - 0.9);
    return road.clearCamera(
      { x: p.x + Math.cos(s.heading * rad) * shift, y: p.y + height, z: p.z + Math.sin(s.heading * rad) * shift },
      s.index,
    ).eye;
  };
  const approach = at(19);
  // Check the approach and both ends of the long pan. A tight bend can
  // block the authored mast for a particular driver or shifted window.
  const corridor = road.street ? 2.2 : 9;
  let mast = tower(time, side, h);
  const visibility = (eye: Point) => {
    let clear = 0;
    for (const t of [19, 20, 21]) {
      const { x, y, z } = at(t);
      if (road.sightLineClear(eye, { x, y: y + 0.58, z }, corridor)) clear++;
    }
    return clear;
  };
  let clear = visibility(mast);
  if (clear < 3) {
    for (const [t, s] of [
      [time, -side],
      [21.25, side],
      [21.25, -side],
      [20, side],
      [20, -side],
    ]) {
      const alternate = tower(t, s, h);
      const score = visibility(alternate);
      if (score > clear) {
        mast = alternate;
        clear = score;
      }
      if (clear === 3) break;
    }
  }
  let first: Point | undefined;
  search: for (const t of [4.875, 5.125, 4.75, 5.5])
    for (const ahead of [0, 4, -3]) {
      const eye = road.kerbCamera(at(t), ahead);
      if (
        [3, 3.75, 4.25].every((t) => {
          const { x, y, z } = at(t);
          return road.sightLineClear(eye, { x, y: y + 0.4, z }, 1.2);
        })
      ) {
        first = eye;
        break search;
      }
    }
  const heading = at(21.25).heading * rad;
  return {
    title: filmTitle(track.id),
    start,
    hero,
    omitted: ids.filter((id) => !field.has(id)),
    broadcast: true,
    firstEye: tuple(first ?? tower(4, 1, height)),
    secondEye: tuple(mast),
    longLens: clamp(1900 / Math.max(1, distance(mast, approach)), 8, 25),
    orbit: Math.atan2(Math.cos(heading), -Math.sin(heading)) + 0.9,
    ceiling: road.ceiling,
  } satisfies Film;
}
