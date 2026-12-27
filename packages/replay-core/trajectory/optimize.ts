import type { Track } from "../types";
import type { RaceExtras } from "../events";
import { toGeo, toLocal } from "../road";
import {
  angle,
  clamp,
  ease,
  lerp,
  rad,
  wrap,
  type PositionSample,
  type RaceData,
  type Recording,
} from "./types";
import { dt, formation, Mode, Path } from "./matching";
import { penetration, TrackFrame, type Station } from "./spatial";
import { withRacingLine } from "./line";
import { ReplayMotion } from "./motion";

export interface Edge {
  left: number;
  right: number;
  confidence: number;
  separation: number;
  weight: number;
}
/** Stable Kahn order. If every remaining node has an incoming edge, relax
 * the weakest side choice before attempting the next extraction. */
export function sideOrder(ids: number[], constraints: Edge[]) {
  const remaining = new Set(ids),
    out: number[] = [];
  let edges = constraints.slice();
  while (remaining.size) {
    const id = [...remaining].find((i) => !edges.some((e) => e.right === i));
    if (id === undefined) {
      const score = (e: Edge) => 100 * e.confidence + e.separation;
      const drop = edges.reduce((a, b) => (score(a) <= score(b) ? a : b));
      edges = edges.filter((e) => e !== drop);
      continue;
    }
    out.push(id);
    remaining.delete(id);
    edges = edges.filter((e) => e.left !== id);
  }
  return out;
}

function encounters(paths: Path[], frame: TrackFrame, launch: number, extras?: Partial<RaceExtras>) {
  const count = paths[0].count;
  const layers: Edge[][] = [];
  for (let i = 0; i < paths.length; i++)
    for (let j = i + 1; j < paths.length; j++) {
      const a = paths[i],
        b = paths[j],
        ids = [a.rec.driver.id, b.rec.driver.id];
      const events =
        extras?.overtakes?.filter(
          (e) => ids.includes(e.overtakingDriverID) && ids.includes(e.overtakenDriverID),
        ) ?? [];
      let end = -Infinity,
        side = 0,
        previous = Infinity;
      for (let k = Math.max(a.start, b.start); k < count; k++) {
        const gap = frame.delta(a.s[k], b.s[k]),
          dist = Math.abs(gap);
        const crossing = Math.abs(previous) <= 15 && gap * previous < 0;
        previous = gap;
        if (
          dist > (crossing ? 24 : 7.8) ||
          a.mode[k] >= Mode.Pit ||
          b.mode[k] >= Mode.Pit ||
          a.limit[k] + b.limit[k] < 2.85 ||
          Math.abs(a.at(k).y - b.at(k).y) >= 2.5
        )
          continue;
        const lateral = a.raw[k] - b.raw[k];
        const confidence = events.some((v) => Math.abs(v.time - k * dt) <= 6)
          ? 3.5
          : crossing
            ? 3
            : Math.abs(lateral) > 1.45
              ? 2
              : k - launch < 110
                ? 1.5
                : 1;
        if ((k - end) * dt > 20) {
          side = Math.sign(lateral);
          if (Math.abs(lateral) < 0.9) {
            side = i < j ? -1 : 1;
            for (let s = a.s[k]; s < a.s[k] + 360; s += 30) {
              const bend = angle(frame.road.at(s + 60).heading - frame.road.at(s).heading);
              if (Math.abs(bend) < 18) continue;
              side = Math.sign(bend) * (gap < 0 ? 1 : -1);
              break;
            }
          }
        }
        const left = side > 0 ? j : i,
          right = side > 0 ? i : j;
        const first = Math.max(0, (k - end) * dt <= 3.5 ? end : k - 10);
        for (let t = first; t <= Math.min(count - 1, k + 10); t++) {
          const layer = (layers[t] ??= []);
          const existing = layer.find(
            (e) => (e.left === i && e.right === j) || (e.left === j && e.right === i),
          );
          const weight = t < k && t >= end ? 1 : ease(1 - Math.abs(t - k) / 10);
          if (existing) {
            existing.confidence = Math.max(existing.confidence, confidence);
            existing.weight = Math.max(existing.weight, weight);
          } else layer.push({ left, right, confidence, separation: Math.abs(lateral), weight });
        }
        end = k;
      }
    }
  // Require five consistent wet or defensive observations, not a single GPS spike.
  let weather = 0;
  for (let k = 4; k < count; k++) {
    while (extras?.weather?.[weather + 1]?.time! <= k * dt) weather++;
    const rain = extras?.weather?.[weather];
    for (const p of paths) {
      if (p.mode[k] !== Mode.Racing || Math.abs(p.raw[k] - p.line[k]) < 1.35) continue;
      const defend = paths.some((q) => {
        const gap = frame.delta(p.s[k], q.s[k]);
        return q.mode[k] === Mode.Racing && gap >= 6 && gap <= 18;
      });
      if (!defend && !(rain && rain.time <= k * dt && rain.rainfall > 0.15)) continue;
      let mean = 0,
        sum2 = 0;
      for (let j = k - 4; j <= k; j++) {
        mean += p.raw[j] / 5;
        sum2 += p.raw[j] ** 2 / 5;
      }
      if (sum2 - mean ** 2 >= 0.65 ** 2 || Math.abs(mean - p.line[k]) <= 1.35) continue;
      for (let j = k - 4; j < Math.min(count, k + 12); j++) {
        const w = 0.55 * ease(Math.min(1, (j - k + 4) / 4, (k + 12 - j) / 4));
        p.d[j] = clamp(lerp(p.line[j], mean, w), -p.limit[j], p.limit[j]);
        p.battle[j] = 1;
      }
    }
  }
  layers.forEach((edges, k) => {
    const pending = new Set(edges.flatMap((e) => [e.left, e.right]));
    while (pending.size) {
      const group = new Set([pending.values().next().value!]);
      for (const i of group)
        for (const e of edges) {
          if (e.left === i) group.add(e.right);
          if (e.right === i) group.add(e.left);
        }
      group.forEach((i) => pending.delete(i));
      const selected = edges.filter((e) => group.has(e.left)),
        ids = sideOrder([...group], selected);
      const bound = Math.min(...ids.map((i) => paths[i].limit[k]));
      const spacing = Math.min(3, (2 * bound) / (ids.length - 1));
      const anchor = ids.reduce((a, b) => (frame.delta(paths[a].s[k], paths[b].s[k]) >= 0 ? a : b));
      const start = clamp(
        paths[anchor].d[k] - spacing * ids.indexOf(anchor),
        -bound,
        bound - spacing * (ids.length - 1),
      );
      ids.forEach((i, index) => {
        const p = paths[i];
        if (p.mode[k] >= Mode.Pit) return;
        const weight = Math.max(
          ...selected.filter((e) => e.left === i || e.right === i).map((e) => e.weight),
        );
        p.d[k] = lerp(p.d[k], start + index * spacing, weight);
        p.battle[k] = 1;
      });
    }
  });
  for (const p of paths)
    for (let pass = 0; pass < 18; pass++) {
      let changed = false;
      for (let j = 1; j < count - 1; j++) {
        const i = pass % 2 ? count - 1 - j : j;
        if (!p.battle[i]) continue;
        const prev = p.d[i - 1],
          next = p.d[i + 1],
          middle = 0.5 * (prev + next);
        const range = Math.max(0, Math.min((7 * dt * dt) / 2, 3.2 * dt - Math.abs(prev - next) / 2));
        const d = clamp(clamp(p.d[i], middle - range, middle + range), -p.limit[i], p.limit[i]);
        if (Math.abs(d - p.d[i]) > 1e-5) {
          p.d[i] = d;
          changed = true;
        }
      }
      if (!changed) break;
    }
}

/** Limit queue corrections to the local encounter. A blocked pit portal
 * cannot absorb a negative arc. Repeatedly subtracting the same intrusion
 * there sends a fictitious braking wave through unrelated earlier laps. */
function brake(p: Path, k: number, target: number) {
  const pit = p.mode[k] === Mode.Pit;
  const minimum = Math.max(pit ? 0 : -Infinity, p.base[k] - 6.65 * (pit ? 5 : 2));
  const next = Math.max(minimum, target);
  if (next >= p.s[k] - 1e-6) return false;
  p.s[k] = next;
  return true;
}

/** Reverse-time queue propagation, followed by forward recovery. All
 * reductions run in stable driver order, independent of worker scheduling. */
function separate(paths: Path[]) {
  const n = paths[0].count,
    poses: Station[] = [];
  const pairs: [number, number][] = [];
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) pairs.push([i, j]);
  const active = new Uint8Array(n).fill(1);
  function mark(k: number) {
    active.fill(1, Math.max(0, k - 2), Math.min(n, k + 3));
  }
  for (let pass = 0; pass < 32; pass++) {
    let changed = false;
    for (let k = n - 1; k >= 0; k--) {
      if (!active[k]) continue;
      active[k] = 0;
      paths.forEach((p, i) => {
        if (p.mode[k]) poses[i] = p.at(k);
      });
      for (const [i, j] of pairs) {
        const a = paths[i],
          b = paths[j];
        if (!a.mode[k] || !b.mode[k] || a.mode[k] === Mode.Retired || b.mode[k] === Mode.Retired) continue;
        const u = poses[i],
          v = poses[j];
        if (Math.abs(u.y - v.y) > 2.5 || (u.x - v.x) ** 2 + (u.z - v.z) ** 2 > 35 ** 2) continue;
        const pad = clamp((Math.max(Math.abs(u.curvature), Math.abs(v.curvature)) - 0.018) * 10, 0, 0.5);
        const length = 6.65 + pad,
          width = 2.75 + 0.65 * pad;
        let hit = penetration(u, v, length, width);
        let swept = false;
        if (!hit && k + 1 < n && (u.x - v.x) ** 2 + (u.z - v.z) ** 2 < 22 ** 2) {
          const gap = a.frame.delta(a.s[k], b.s[k]),
            next = a.frame.delta(a.s[k + 1], b.s[k + 1]);
          const tests = pass < 24 ? [0.25, 0.5, 0.75] : [0.2, 0.4, 0.6, 0.8];
          if (gap * next < 0) tests.push(gap / (gap - next));
          for (const t of tests) {
            hit = penetration(a.at(k, t), b.at(k, t), length, width);
            if (hit) {
              swept = true;
              break;
            }
          }
        }
        if (!hit) continue;
        // For a crossing, commit the same ordering at both ends. Moving only
        // one end can interchange the lanes at the next swept sub-tick.
        const side =
          swept && Math.abs(a.d[k + 1] - b.d[k + 1]) > 0.4 ? a.d[k + 1] - b.d[k + 1] : a.d[k] - b.d[k];
        const [left, right] = side > 0 ? [b, a] : [a, b];
        const canPass =
          left.limit[k] + right.limit[k] >= width + 0.08 && Math.abs(angle(u.heading - v.heading)) < 45;
        if (canPass && (pass < 24 || swept)) {
          for (let tick = k; tick <= k + Number(swept); tick++) {
            const sep = Math.min(left.limit[tick] + right.limit[tick], width + 0.2);
            const target = clamp(
              0.5 * (left.d[tick] + right.d[tick] - sep),
              -left.limit[tick],
              right.limit[tick] - sep,
            );
            left.d[tick] = target;
            right.d[tick] = target + sep;
            left.battle[tick] = right.battle[tick] = 1;
          }
        } else {
          const along = (v.x - u.x) * Math.sin(u.heading * rad) - (v.z - u.z) * Math.cos(u.heading * rad);
          const trailing = along > 0 ? a : b;
          if (!brake(trailing, k, trailing.s[k] - hit.along - 0.3)) continue;
        }
        mark(k);
        changed = true;
        poses[i] = a.at(k);
        poses[j] = b.at(k);
      }
    }
    if (!changed) break;
    for (const p of paths)
      for (const sign of [-1, 1])
        for (let idx = 1; idx < n; idx++) {
          const k = sign === 1 ? idx : n - 1 - idx,
            j = k - sign;
          if (
            !p.mode[k] ||
            !p.mode[j] ||
            p.mode[k] === Mode.Retired ||
            p.mode[j] === Mode.Retired ||
            (p.mode[k] === Mode.Pit) !== (p.mode[j] === Mode.Pit)
          )
            continue;
          const target = Math.min(
            p.base[k],
            p.base[k] + p.s[j] - p.base[j] + (sign < 0 ? 5.5 : 4.2) * dt,
            sign < 0 ? p.s[j] : Infinity,
          );
          if (brake(p, k, target)) mark(k);
        }
  }
  // The final backwards brake wave can change opening gaps after the last SAT
  // sweep. There is no prior interval to smooth, so pull the trailing slot
  // backwards until it is clear, then ease the correction out after launch.
  for (let pass = 0; pass < paths.length; pass++) {
    let changed = false;
    for (const [i, j] of pairs) {
      const a = paths[i],
        b = paths[j];
      if (a.start || b.start || a.mode[0] >= Mode.Pit || b.mode[0] >= Mode.Pit) continue;
      const u = a.at(0),
        v = b.at(0),
        hit = penetration(u, v, 6.35, 2.45);
      if (!hit || Math.abs(u.y - v.y) > 2.5) continue;
      const rear = a.frame.delta(a.s[0], b.s[0]) < 0 ? a : b;
      const shift = hit.along + 0.2;
      for (let k = 0; k < n && k * dt < 1.6 && rear.mode[k] < Mode.Pit; k++) {
        brake(rear, k, rear.s[k] - shift * (1 - ease((k * dt) / 1.6)));
        rear.battle[k] = 1;
      }
      changed = true;
    }
    if (!changed) break;
  }
}

function reconstruct(p: Path, duration: number): Recording {
  const raw = p.rec.samples,
    delay = movingDelay(p),
    samples: PositionSample[] = [];
  let index = 0;
  function emit(time: number, station: Station, heading: number) {
    while (index + 1 < raw.length && raw[index + 1].time <= time) index++;
    const [longitude, latitude] = toGeo(p.frame.track, station.x, station.z);
    const a = raw[index],
      b = raw[index + 1],
      sample = { ...a, time, latitude, longitude, heading };
    if (b && b.time - a.time <= 2) {
      for (const key of ["speedKPH", "brake", "throttle", "rpm", "gapToLeader"] as const) {
        if (a[key] == null || b[key] == null) continue;
        const value = lerp(a[key]!, b[key]!, clamp((time - a.time) / (b.time - a.time), 0, 1));
        sample[key] = key === "rpm" ? Math.round(value) : value;
      }
    }
    // The wire stores integer microseconds. A truncated final interval may
    // otherwise introduce two samples at exactly the same encoded time.
    if (samples.length && Math.round(samples[samples.length - 1].time * 1e6) === Math.round(time * 1e6))
      samples[samples.length - 1] = sample;
    else samples.push(sample);
  }
  for (let k = p.start; k < p.count; k++) {
    const time = k * dt,
      station = p.at(k);
    if (p.mode[k] === Mode.Retired) {
      const start = time - 0.1;
      if (samples.length && start > samples.at(-1)!.time && start < duration) {
        emit(start, station, station.heading);
        samples.at(-1)!.speedKPH = 0;
      }
      emit(duration, station, station.heading);
      samples.at(-1)!.speedKPH = 0;
      break;
    }
    const curvature = Math.abs(station.curvature);
    const step =
      curvature > 0.035
        ? 0.08
        : curvature > 0.012
          ? 0.09
          : p.battle[k] || p.mode[k] === Mode.Pit
            ? 0.19
            : 0.5;
    const parts = Math.ceil(dt / Math.max(step, duration / 194000));
    for (let j = 0; j < parts && time + (dt * j) / parts < duration; j++) {
      if (
        !j &&
        samples.length &&
        step === 0.5 &&
        time - samples.at(-1)!.time < 0.39 &&
        !p.battle[k - 1] &&
        p.mode[k] === p.mode[k - 1] &&
        p.mode[k] === p.mode[k + 1]
      )
        continue;
      const t = j / parts,
        pose = j ? p.at(k, t) : station;
      const before = !j && k > p.start ? p.at(k - 1, 0.9) : p.at(k, Math.max(0, t - 0.1));
      const after = p.at(k, Math.min(1, t + 0.1));
      const dx = after.x - before.x,
        dz = after.z - before.z;
      const slip = dx * dx + dz * dz < 0.0001 ? 0 : angle(Math.atan2(dx, -dz) / rad - pose.heading);
      emit(
        k === p.start && !j && delay ? delay : time + dt * t,
        pose,
        wrap(pose.heading + clamp(slip, -0.28 / rad, 0.28 / rad)),
      );
    }
    if (k === p.count - 1) {
      const end = p.at(k - 1, clamp((duration - (k - 1) * dt) / dt, 0, 1));
      emit(duration, end, end.heading);
    }
  }
  if (delay && samples.length) {
    const fix = raw[1];
    if (samples[0].time > delay) samples.unshift({ ...samples[0], time: delay });
    samples[0].speedKPH = fix.speedKPH;
    const { latitude, longitude, heading } = samples[0];
    samples.unshift({ latitude, longitude, heading, time: 0, speedKPH: null });
  }
  if (samples.length > 195000) {
    const step = (samples.length - 1) / 194999;
    return { ...p.rec, samples: Array.from({ length: 195000 }, (_, i) => samples[Math.round(i * step)]) };
  }
  return { ...p.rec, samples };
}
const movingDelay = (p: Path) => (p.start ? p.rec.samples[1].time : 0);

export function optimize(replay: RaceData, track: Track, extras?: Partial<RaceExtras>): RaceData {
  if (replay.trajectoryVersion === 2) return replay;
  const duration = Math.max(...replay.recordings.map((r) => r.samples.at(-1)!.time));
  const count = 1 + Math.ceil(duration / dt),
    frame = new TrackFrame(withRacingLine(track));
  if (count * replay.recordings.length > 2_500_000)
    throw new Error("Replay is too long for the in-memory optimizer");
  const paths = replay.recordings.map((r) => new Path(r, count, frame));
  const launch = formation(paths, frame);
  encounters(paths, frame, launch, extras);
  separate(paths);
  const recordings = paths.map((p) => reconstruct(p, duration));
  const fits = recordings.map((r) => new ReplayMotion(r.samples, { optimizedTrajectory: true }));
  // Test the actual fitted path, not just the 5 Hz keys. Refit only drivers
  // touched by a swept pass, preserving deterministic driver ordering.
  for (let round = 0; round < 6; round++) {
    const dirty = new Set<number>();
    const at = (i: number, t: number) => {
      const p = fits[i].sample(t),
        [x, z] = toLocal(track, p.longitude, p.latitude);
      return { x, z, heading: p.heading };
    };
    for (let k = count - 2; k >= 0; k--) {
      const pose = paths.map((_, i) => at(i, k * dt));
      for (let i = 0; i < paths.length; i++)
        for (let j = i + 1; j < paths.length; j++) {
          const a = paths[i],
            b = paths[j];
          if (
            k < a.start ||
            k < b.start ||
            a.mode[k] === Mode.Retired ||
            b.mode[k] === Mode.Retired ||
            (pose[i].x - pose[j].x) ** 2 + (pose[i].z - pose[j].z) ** 2 > 11.5 ** 2 ||
            Math.abs(a.at(k).y - b.at(k).y) > 2.5
          )
            continue;
          for (let sub = 0; sub <= 12; sub++) {
            const time = (k + sub / 12) * dt,
              u = at(i, time),
              v = at(j, time);
            const hit = penetration(u, v, 5.74, 2.06);
            if (!hit) continue;
            const rear =
              (v.x - u.x) * Math.sin(u.heading * rad) - (v.z - u.z) * Math.cos(u.heading * rad) > 0 ? i : j;
            const path = paths[rear];
            const [left, right] = a.d[k] > b.d[k] ? [b, a] : [a, b];
            if (left.limit[k] + right.limit[k] >= 3 && Math.abs(angle(u.heading - v.heading)) < 60) {
              for (let tick = Math.max(0, k - 1); tick <= Math.min(count - 1, k + 2); tick++) {
                const sep = Math.min(left.limit[tick] + right.limit[tick], 3.1 + 0.04 * round);
                const target = clamp(
                  0.5 * (left.d[tick] + right.d[tick] - sep),
                  -left.limit[tick],
                  right.limit[tick] - sep,
                );
                left.d[tick] = target;
                right.d[tick] = target + sep;
                left.battle[tick] = right.battle[tick] = 1;
              }
              dirty.add(i);
              dirty.add(j);
            } else {
              for (let tick = k; tick <= k + 1; tick++)
                if (brake(path, tick, path.s[tick] - Math.min(2, hit.along + 0.3))) dirty.add(rear);
            }
            break;
          }
        }
    }
    if (!dirty.size) break;
    separate(paths);
    paths.forEach((p, i) => {
      // The queue solver may move a following driver as well.
      if (!dirty.has(i) && !p.s.some((s, k) => s !== p.base[k] || p.d[k] !== p.line[k])) return;
      recordings[i] = reconstruct(p, duration);
      fits[i] = new ReplayMotion(recordings[i].samples, { optimizedTrajectory: true });
    });
  }
  return { ...replay, trajectoryVersion: 2, recordings };
}
