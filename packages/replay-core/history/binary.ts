import {
  CONTACT_BYTES, DETAIL_BYTES, DETAIL_STEPS, MAX_TIME_US, POSE_BYTES,
  TELEMETRY_BYTES, poseBytes, type ReplayChunk,
} from "./wire";

/** Little-endian, time-major poses. Every tick contains every driver in
 * manifest order. Yaw is clockwise in radians from north (local -Z). */
export const Pose = {
  mapX: 0, mapZ: 1, mapYaw: 2,
  x: 3, y: 4, z: 5, yaw: 6, pitch: 7, bank: 8, odometer: 9, steering: 10,
  station: 11, progress: 12, gap: 13, interval: 14, flags: 15,
} as const;
export const Flag = { onCircuit: 1, inPit: 2, delayed: 4, continuous: 8, kerb: 16 } as const;
export const STRIDE = POSE_BYTES / 4;

/** Telemetry retains native timestamps. The Uint32 index at the file start
 * uses row numbers, with one sentinel entry after the last driver. */
export const Field = { time: 0, speed: 8, throttle: 12, brake: 16, rpm: 20, gear: 24, drs: 25, position: 26 } as const;

export interface DecodedChunk {
  poses: Float32Array<ArrayBuffer>;
  telemetry: DataView<ArrayBuffer>;
  /** Base row number to one-based detail record, zero for regular rows. */
  detailIndex?: Uint32Array<ArrayBuffer>;
  /** Detail substep number to first interior X/Z float offset, zero otherwise. */
  contactIndex?: Uint32Array<ArrayBuffer>;
}

export interface ChunkLayout {
  chunk: ReplayChunk;
  stepUs: number;
  padding?: number;
  driverCount: number;
}

function validFraction(x: number) {
  return Number.isNaN(x) || (x >= 0 && x <= 1);
}

function checkRows(data: DataView, driverCount: number) {
  const first = (driverCount + 1) * 4;
  const count = (data.byteLength - first) / TELEMETRY_BYTES;
  if (data.byteLength < first || data.getUint32(0, true) !== 0 ||
      count !== data.getUint32(driverCount * 4, true)) throw new Error("Invalid telemetry index.");
  let row = 0;
  for (let i = 0; i < driverCount; i++) {
    const end = data.getUint32((i + 1) * 4, true);
    if (end > count || end < row + 2) throw new Error("Incomplete driver telemetry.");
    let previousUs = -1;
    for (; row < end; row++) {
      const offset = first + row * TELEMETRY_BYTES;
      const timeUs = data.getFloat64(offset, true);
      const speed = data.getFloat32(offset + Field.speed, true);
      const rpm = data.getInt32(offset + Field.rpm, true);
      const gear = data.getInt8(offset + Field.gear);
      const drs = data.getInt8(offset + Field.drs);
      const position = data.getInt8(offset + Field.position);
      if (!Number.isSafeInteger(timeUs) || timeUs <= previousUs || timeUs > MAX_TIME_US ||
          speed < 0 || speed > 500 || !validFraction(data.getFloat32(offset + Field.throttle, true)) ||
          !validFraction(data.getFloat32(offset + Field.brake, true)) ||
          rpm < -1 || rpm > 25_000 || gear < -1 || gear > 8 || drs < -1 || drs > 1 ||
          position < -1 || position === 0 || position > 24) throw new Error("Invalid telemetry sample.");
      previousUs = timeUs;
    }
  }
}

function checkPoses(poses: Float32Array, start: number, end: number) {
  for (let i = start; i < end; i += STRIDE) {
    for (let k = 0; k < Pose.gap; k++) {
      if (!Number.isFinite(poses[i + k])) throw new Error("Invalid replay pose.");
    }
    const flags = poses[i + Pose.flags];
    if (!Number.isInteger(flags) || flags < 0 || flags > 31 ||
        Math.abs(poses[i + Pose.gap]) > 86_400 ||
        Math.abs(poses[i + Pose.interval]) > 86_400) throw new Error("Invalid replay timing or state.");
  }
}

/** Run once per chunk in the decoder worker, then transfer the verified views
 * with their backing buffers. No per-frame message passing or JSON decoding. */
export function decodeChunk(layout: ChunkLayout, poseBuffer: ArrayBuffer, telemetryBuffer: ArrayBuffer): DecodedChunk {
  const { chunk, stepUs, padding = 1, driverCount } = layout;
  const gridBytes = poseBytes(chunk, stepUs, driverCount, padding);
  const rows = chunk.detailRows ?? 0;
  const contacts = chunk.contactRows ?? 0;
  const contactStart = gridBytes + rows * DETAIL_BYTES;
  if (contacts > rows * DETAIL_STEPS || poseBuffer.byteLength !== contactStart + contacts * CONTACT_BYTES ||
      telemetryBuffer.byteLength !== chunk.telemetry.bytes) throw new Error("Replay chunk length mismatch.");
  const poses = new Float32Array(poseBuffer);
  const telemetry = new DataView(telemetryBuffer);
  checkPoses(poses, 0, gridBytes / 4);
  checkRows(telemetry, driverCount);
  if (!rows) return { poses, telemetry };

  const details = new DataView(poseBuffer);
  const detailIndex = new Uint32Array(gridBytes / POSE_BYTES);
  const limit = detailIndex.length - (padding + 1) * driverCount;
  let previous = padding * driverCount - 1;
  for (let i = gridBytes; i < contactStart; i += DETAIL_BYTES) {
    const row = details.getUint32(i, true);
    if (row <= previous || row >= limit) throw new Error("Invalid replay detail index.");
    previous = row;
    const first = i / 4 + 1;
    detailIndex[row] = (i - gridBytes) / DETAIL_BYTES + 1;
    checkPoses(poses, first, first + (DETAIL_STEPS - 1) * STRIDE);
  }
  if (!contacts) return { poses, telemetry, detailIndex };

  const contactIndex = new Uint32Array(rows * DETAIL_STEPS);
  previous = -1;
  for (let i = contactStart; i < poseBuffer.byteLength; i += CONTACT_BYTES) {
    const step = details.getUint32(i, true);
    if (step <= previous || step >= contactIndex.length) throw new Error("Invalid replay contact index.");
    previous = step;
    contactIndex[step] = i / 4 + 1;
    for (let k = i / 4 + 1; k < (i + CONTACT_BYTES) / 4; k++) {
      if (!Number.isFinite(poses[k])) throw new Error("Invalid replay contact pose.");
    }
  }
  return { poses, telemetry, detailIndex, contactIndex };
}
