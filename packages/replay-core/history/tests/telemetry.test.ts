import { expect, test } from "bun:test";
import { Field } from "../binary";
import { telemetryAt } from "../telemetry";
import { TELEMETRY_BYTES as ROW, US } from "../wire";

type RecordRow = [
  timeUs: number, speed: number, throttle: number, brake: number,
  rpm: number, gear: number, drs: number, position: number,
];

function recording(rows: RecordRow[]) {
  const data = new DataView(new ArrayBuffer(8 + ROW * rows.length));
  data.setUint32(4, rows.length, true);
  rows.forEach(([time, speed, throttle, brake, rpm, gear, drs, position], i) => {
    const base = 8 + i * ROW;
    data.setFloat64(base, time, true);
    data.setFloat32(base + Field.speed, speed, true);
    data.setFloat32(base + Field.throttle, throttle, true);
    data.setFloat32(base + Field.brake, brake, true);
    data.setInt32(base + Field.rpm, rpm, true);
    data.setInt8(base + Field.gear, gear);
    data.setInt8(base + Field.drs, drs);
    data.setInt8(base + Field.position, position);
  });
  return (timeUs: number, derive: (t: number) => number | null = () => null) =>
    telemetryAt(data, 1, 0, timeUs, derive);
}

test("gear, DRS and standings switch at the source microsecond, independent of pose frequency", () => {
  const sample = recording([
    [0, 200, 0, 1, 11001, 6, 0, 2],
    [317_126, 240, 1, 0, 10000, 6, 0, 2],
    [528_317, 260, 1, 0, 8500, 7, 1, 1],
    [2 * US, 300, 1, 0, 12000, 7, 1, 1],
  ]);
  // Native rounding is half away from zero, including a falling RPM.
  expect(sample(158_563)).toMatchObject({ speedKPH: 220, throttle: .5, brake: .5, rpm: 10500 });
  expect(sample(528_316)).toMatchObject({ gear: 6, drs: false, position: 2, rpm: 10000 });
  expect(sample(528_317)).toMatchObject({ gear: 7, drs: true, position: 1, rpm: 8500 });
  expect(sample(US).rpm).toBe(8500); // Don't smooth through a gap longer than 1 s.
  expect(sample(3 * US)).toMatchObject({ speedKPH: 300, rpm: 12000, gear: 7, position: 1 });
  expect(Object.values(sample(US).provenance).every(source => source === "recorded")).toBeTrue();
});

test("estimates only missing channels and preserves unknowns without a speed window", () => {
  const sample = recording([
    [0, 100, 0, 1, 0, 0, 0, -1],
    [US, NaN, NaN, NaN, -1, -1, -1, -1],
    [2 * US, NaN, NaN, NaN, -1, -1, -1, -1],
  ]);
  expect(sample(0, () => 95)).toMatchObject({
    speedKPH: 95, gear: 0, rpm: 0, throttle: 0, brake: 1, drs: false, position: 0,
    provenance: { speedKPH: "derived", gear: "recorded", brake: "recorded" },
  });
  expect(sample(US, t => 300 + 24 * (t / US - 1))).toMatchObject({
    speedKPH: 300, gear: 8, rpm: 9500, throttle: 1, brake: 0, drs: true,
    provenance: { speedKPH: "derived", gear: "estimated", throttle: "estimated", drs: "estimated" },
  });
  const slowing = sample(US, t => 70 - 14.4 * (t / US - 1));
  expect(slowing.gear).toBe(2);
  expect(slowing.brake).toBeCloseTo(.5);
  expect(Object.values(sample(US).provenance).every(source => source === "unknown")).toBeTrue();
});
