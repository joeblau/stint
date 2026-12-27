import { expect, test } from 'bun:test';
import { DataUtils } from 'three/webgpu';
import { BakedIrradiance } from '../../terrain/irradiance';
import { adaptExposure, environmentGain, incidentLight } from '../photometry';
import { bakeIrradiance } from '../../../../tools/web-export/venues/irradiance';
import { fitGrade } from '../../../../tools/bench/venue-color';

test('illuminance is independent of camera exposure and adaptation is frame-rate independent', () => {
  const noon = incidentLight(1, 54, 0),
    overcast = incidentLight(1, 54, 1);
  expect(noon.directLux).toBeGreaterThan(85_000);
  expect(overcast.directLux).toBe(0);
  expect(overcast.skyLux).toBeGreaterThan(noon.skyLux);
  expect(environmentGain(1, 54, noon.skyLux, noon.workingScale)).toBeCloseTo(.62);
  expect(environmentGain(1, 54, overcast.skyLux, overcast.workingScale)).toBeGreaterThan(.62);
  expect(incidentLight(0, 54, 0).directLux).toBe(0.25);
  expect(adaptExposure(adaptExposure(1, 2, 0.5), 2, 0.5)).toBeCloseTo(adaptExposure(1, 2, 1), 8);
});

test('a red wall contributes baked diffuse bounce, and the ground probes face upward into the car', () => {
  const ground = {
    name: 'Asphalt',
    positions: [-30, 0, -30, 30, 0, -30, 30, 0, 30, -30, 0, 30],
    indices: [0, 1, 2, 0, 2, 3],
    material: { name: 'road', color: [0.1, 0.1, 0.1], roughness: 1, metalness: 0 },
  };
  const wall = {
    ...ground,
    name: 'Wall',
    positions: [0, 0, -30, 0, 15, -30, 0, 15, 30, 0, 0, 30],
    material: { ...ground.material, color: [0.76, 0.04, 0.01] },
  };
  const bytes = bakeIrradiance([ground, wall]);
  const width = bytes.readUInt16LE(4);
  // The receiver is one cell to the left of the wall.
  const cell = 24 + 4 * (30 * width + 29);
  expect(bytes[cell]).toBeGreaterThan(bytes[cell + 1]);
  expect(bytes[cell + 3]).toBeLessThan(255);
  const field = new BakedIrradiance();
  expect(field.visibilityAt(0, 0)).toBe(1);
  field.install(Uint8Array.from(bytes).buffer, 0, 15);
  const x = bytes.readFloatLE(8) + 29.5 * bytes.readFloatLE(16) / width;
  const z = bytes.readFloatLE(12) + 30.5 * bytes.readFloatLE(20) / bytes.readUInt16LE(6);
  expect(field.visibilityAt(x, z)).toBeCloseTo(bytes[cell + 3] / 255);
  const grid = field.probes!;
  expect(grid.boundingBox.containsPoint(grid.position)).toBeTrue();
  const sh = grid.texture!.image.data as Uint16Array;
  expect(DataUtils.fromHalfFloat(sh[0])).toBeGreaterThan(0);
  expect(DataUtils.fromHalfFloat(sh[3])).toBeLessThan(0);
  field.dispose();
});

test('least-squares patch fitting recovers a known display-linear grade', () => {
  const fit = fitGrade([
    { name: 'asphalt', replay: [0.1, 0.1, 0.1], reference: [0.12, 0.1, 0.08] },
    { name: 'grass', replay: [0.2, 0.5, 0.4], reference: [0.24, 0.5, 0.32] },
  ]);
  expect(fit.gain[0]).toBeCloseTo(1.2);
  expect(fit.gain[2]).toBeCloseTo(0.8);
  expect(fit.afterRMSE).toBeLessThan(1e-12);
});
