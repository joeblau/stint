/** Browser worker and Bun share one encoder. No DOM, Swift or GPU dependency. */
import { grid } from "@stint/replay-core/catalog";
import { parseExtras } from "@stint/replay-core/events";
import { sha256 } from "@stint/replay-core/hash";
import { decodeChunk, Flag } from "@stint/replay-core/history/binary";
import { after, CHUNK, encodePoses, encodeTelemetry, micros, PADDING, STEP } from "@stint/replay-core/history/encode";
import { appleDate, circuitHash, safeAudioName, type NativeManifest, type SavedRace } from "@stint/replay-core/history/native";
import { MAX_FILE_BYTES, parseManifest, US, type ReplayChunk, type ReplayFile, type ReplayManifest } from "@stint/replay-core/history/wire";
import { validateReplay } from "@stint/replay-core/validate";
import { toLocal } from "@stint/replay-core/road";
import { parseTiming, RaceTiming } from "@stint/replay-core/timing";
import { rectify } from "@stint/replay-core/trajectory/rectify";
import { ReplayMotion, type MotionArchive } from "@stint/replay-core/trajectory/motion";
import type { RaceData } from "@stint/replay-core/trajectory/types";
import type { CarState, RaceFrame, Replay, Track } from "@stint/replay-core/types";
import { planCircuitFilm } from "../../../packages/scene/venue/film";
import { MiamiMotion } from "../../../packages/scene/venue/motion";
import { planClearance } from "./clearance";

const rad = Math.PI / 180;
export function canonical(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value, (_, data) => {
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return Object.fromEntries(Object.keys(data).sort().map(k => [k, data[k]]));
    }
    return data;
  }));
}

interface Options {
  saved: SavedRace;
  extras: unknown;
  track: Track;
  lock?: NativeManifest;
  replaySHA256: string;
  audio?: Record<string, ArrayBuffer>;
  seconds?: number;
  preview?: boolean;
  reoptimize?: boolean;
  privateRadio?: boolean;
  archive?: MotionArchive[];
  onCurves?(curves: MotionArchive[]): Promise<void>;
  progress?(completed: number, total: number): void;
  write(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
}

export function session(data: RaceData, track: Track, timing: RaceTiming, motions: ReplayMotion[], duration: number, refined = false) {
  const drivers = data.recordings.map(({ driver }) => ({
    ...driver, team: driver.team ?? grid.find(d => d.id === driver.id)?.team ?? "",
  }));
  const firstPlaybackTime = Math.min(duration, ...motions.map(m => m.movingStartDelay));
  let clearance: ReturnType<typeof planClearance> | undefined;
  function frame(time: number): RaceFrame {
    const us = micros(time);
    const cars = data.recordings.map(({ samples }, i) => {
      const driver = drivers[i], motion = motions[i];
      const s = Math.max(0, after(samples, us) - 1);
      const a = samples[s], b = samples[Math.min(s + 1, samples.length - 1)];
      const pose = motion.sample(Math.min(time, samples.at(-1)!.time));
      const [x, z] = toLocal(track, pose.longitude, pose.latitude);
      const dt = b.time - a.time;

      const speed = a.speedKPH == null ? null :
        dt && b.speedKPH != null ? a.speedKPH + (b.speedKPH - a.speedKPH) * (time - a.time) / dt : a.speedKPH;
      const visible = time >= motion.movingStartDelay;
      return {
        driver, x, y: 0, z, mapX: x, mapZ: z, lat: pose.latitude, lon: pose.longitude, heading: pose.heading,
        mapHeading: pose.heading, yawRate: pose.yawRate ?? undefined, motionRange: pose.motionRange,
        pitch: 0, roll: 0, steering: 0, distance: pose.odometer, s: 0, inPit: false, visible, opacity: Number(visible),
        speedKPH: speed, gear: a.gear ?? null, rpm: a.rpm ?? null, throttle: a.throttle ?? null,
        brake: a.brake ?? null, drs: a.drs ?? null, provenance: {}, position: a.racePosition ?? 99,
        lap: 1, gap: a.gapToLeader ?? null, interval: null, lastLap: null, bestLap: null,
        sectors: [], tyre: null, tyreAge: null, pitStops: null, gridPosition: null,
      } satisfies CarState & { motionRange: [number, number] | null };
    });
    clearance?.(cars, time);
    return { time, lap: 1, cars };
  }
  const replay: Replay = {
    source: "historical", duration, firstPlaybackTime, totalLaps: data.totalLaps ?? null,
    drivers, sample: frame, ensure: async () => {}, dispose() {},
  };
  const venue = new MiamiMotion(track, replay);
  if (refined && drivers.length > 1) clearance = planClearance(track, venue.road, frame, duration);
  function poses(us: number) {
    const t = us / US;
    const raw = frame(t);
    const order = raw.cars.slice().sort((a, b) => a.position - b.position);
    return venue.evaluate(raw).map((pose, i) => {
      const car = raw.cars[i] as CarState & { motionRange: [number, number] | null };
      const id = car.driver.id;
      const rank = order.indexOf(car);
      const gap = rank === 0 ? 0 : car.gap ?? timing.timeBehind(id, order[0].driver.id, t) ?? NaN;
      const ahead = order[rank - 1];
      const interval = !ahead ? NaN : typeof car.gap === "number" && typeof ahead.gap === "number"
        ? Math.max(0, car.gap - ahead.gap) : timing.timeBehind(id, ahead.driver.id, t) ?? NaN;
      const station = pose.station, first = track.points[station].s;
      const width = (track.points[station + 1]?.s ?? track.length) - first;
      const flags = (pose.onCircuit ? Flag.onCircuit : 0) | (pose.inPit ? Flag.inPit : 0) |
        (!car.visible ? Flag.delayed : 0) | (car.motionRange ? Flag.continuous : 0) | (pose.kerb ? Flag.kerb : 0);
      return Float32Array.of(car.mapX, car.mapZ, car.mapHeading * rad,
        pose.x, pose.y, pose.z, pose.heading * rad, pose.pitch, pose.bank, car.distance, pose.steering,
        station + (pose.s - first) / width, timing.distance(id, t) ?? car.distance, Number(gap), interval, flags);
    });
  }
  const film = (limit: number) => planCircuitFilm(track, { ...replay, duration: limit, sample(time) {
    const source = frame(time);
    const cars = venue.evaluate(source);
    // Estimate speed solely for film traffic selection. Feeding a synthetic
    // value to the native placement solver would change the recorded yaw.
    cars.forEach((car, i) => {
      if (car.speedKPH != null) return;
      const end = Math.min(duration, time + .4), start = Math.max(0, time - .4);
      car.speedKPH = 3.6 * (motions[i].sample(end).odometer - motions[i].sample(start).odometer) / (end - start);
    });
    return { ...source, cars };
  } });
  return { replay, drivers, poses, firstPlaybackTime, film };
}

export async function exportPortable(options: Options) {
  const { saved, lock, track, audio = {}, seconds, replaySHA256, write } = options;
  if (!track.roadSHA256 || !track.lineSHA256 || track.id !== saved.circuitID) throw new Error("Missing or mismatched survey.");
  if (seconds != null && (!Number.isFinite(seconds) || seconds < .001 || seconds > 86_400)) {
    throw new Error("Expected 0.001 to 86400 seconds.");
  }
  const prepared = !options.reoptimize && saved.replay.trajectoryVersion === 2 && (!lock || (lock.trajectoryVersion === 2 &&
    lock.roadSHA256 === track.roadSHA256 && lock.lineSHA256 === track.lineSHA256));
  const metadata = parseExtras(options.extras);
  let data = saved.replay;
  let summary = lock?.rectificationSummary;
  if (!prepared) {
    const result = rectify({ ...data, trajectoryVersion: undefined });
    const { optimize } = await import("@stint/replay-core/trajectory/optimize");
    data = optimize(validateReplay(result.replay), track, metadata);
    summary = (options.reoptimize ? "Web trajectory refinement v1 · " : "") + result.report.summary;
  }
  validateReplay(data);
  if (data.trajectoryVersion !== 2) {
    throw new Error("Expected prepared trajectory v2.");
  }
  const fullDuration = Math.max(...data.recordings.map(r => r.samples.at(-1)!.time));
  const durationUs = Math.min(micros(seconds ?? 86_400), micros(fullDuration));
  if (!Number.isSafeInteger(durationUs) || durationUs < 1) throw new Error("Invalid replay duration.");
  const duration = durationUs / US;
  const timing = RaceTiming.derive(data, track);
  const motionOptions = { circuit: data.circuit, optimizedTrajectory: true };
  const motions = data.recordings.map(({ samples }, i) => {
    if (options.archive?.[i]) {
      try { return new ReplayMotion(samples, motionOptions, options.archive[i]); }
      catch { /* Corrupt or outdated derivative. Refit from the verified samples. */ }
    }
    return new ReplayMotion(samples, motionOptions);
  });
  if (options.onCurves) await options.onCurves(motions.map(m => m.archive()));
  const { drivers, poses, firstPlaybackTime, film } = session(data, track, timing, motions, fullDuration, !prepared);

  async function emit(path: string, bytes: Uint8Array<ArrayBuffer>, hashed = true): Promise<ReplayFile> {
    if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Invalid asset size for " + path);
    const digest = await sha256(bytes);
    if (hashed) path = path.replace(/(\\.[a-z]+)$/, "-" + digest.slice(0, 16) + "$1");
    await write(path, bytes);
    return { path, sha256: digest, bytes: bytes.length };
  }


  if (options.seconds != null) {
    for (const name of ["raceControl", "teamRadio", "weather", "overtakes", "lapTelemetry"] as const) {
      const stream = metadata[name];
      while (stream.length && stream.at(-1)!.time > duration) stream.pop();
    }
    metadata.classifications = [];
  }
  if (Object.keys(audio).length > 40) throw new Error("Too many local radio clips.");
  const clips = new Map<string, ReplayFile>();
  for (const clip of metadata.teamRadio) {
    if (!options.privateRadio) Reflect.deleteProperty(clip, "remoteURL");
    const name = clip.localAudioFilename;
    if (!name || !Object.hasOwn(audio, name)) { delete clip.localAudioFilename; continue; }
    if (!clips.has(name)) clips.set(name, await emit("audio/" + safeAudioName(name), new Uint8Array(audio[name]), false));
  }
  const driverTiming = parseTiming(timing.data);
  for (const row of Object.values(driverTiming)) {
    row.crossings = row.crossings.filter(([, time]) => time <= duration);
    row.pitStops = row.pitStops.filter(stop => stop.entryTime <= duration);
  }
  const extras = await emit("extras.json", canonical({ ...metadata, timing: driverTiming }));
  const candidate = duration >= 30 ? await film(duration) : undefined;
  const plan = candidate && candidate.start + 30 <= duration ? candidate : undefined;
  const chunks: ReplayChunk[] = [];
  for (let startUs = 0; startUs < durationUs; startUs += CHUNK) {
    const endUs = Math.min(startUs + CHUNK, durationUs);
    const number = String(chunks.length).padStart(4, "0");
    const { bytes, detailRows, contactRows } = encodePoses(startUs, endUs, durationUs, poses);
    const telemetry = encodeTelemetry(data.recordings, startUs, endUs);
    const chunk: ReplayChunk = {
      startUs, endUs, ...await emit("chunks/p" + number + ".bin", bytes),
      telemetry: await emit("chunks/t" + number + ".bin", telemetry),
      detailRows: detailRows || undefined, contactRows: contactRows || undefined,
    };
    decodeChunk({ chunk, stepUs: STEP, padding: PADDING, driverCount: drivers.length }, bytes.buffer, telemetry.buffer);
    chunks.push(chunk);
    options.progress?.(endUs, durationUs);
  }
  const manifest: ReplayManifest = {
    version: 1, title: data.title, source: options.preview || seconds != null ? "preview" : "historical",
    circuitId: track.id, year: saved.year, sessionKey: saved.sessionKey, revision: "", stepUs: STEP, padding: PADDING,
    durationUs, firstPlaybackUs: Math.min(durationUs, micros(firstPlaybackTime)), length: track.length, totalLaps: data.totalLaps,
    trajectoryVersion: 2, roadSHA256: track.roadSHA256, lineSHA256: track.lineSHA256, replaySHA256,
    circuitSHA256: lock?.circuitSHA256 ?? await circuitHash(data.circuit), streams: lock?.includedStreams,
    rectificationSummary: summary || undefined, downloadedAt: saved.downloadedAt != null ? appleDate(saved.downloadedAt) : undefined,
    startDate: data.startDate != null ? appleDate(data.startDate) : undefined,
    drivers, chunks, extras, audio: [...clips.values()], film: plan && { ...plan, circuit: track.id },
  };
  manifest.revision = await sha256(canonical(manifest));
  parseManifest(manifest, track.id);
  await write("manifest.json", canonical(manifest));
  return manifest;
}
