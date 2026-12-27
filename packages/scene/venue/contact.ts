import type { CarState } from '@stint/replay-core/types';
import type { Mesh, Object3D } from 'three/webgpu';
import { chassisLoad, type VenueCarPose } from './road';
import { frontAngle, wheels } from '../cars/pose';

/**
 * Ground the car on the same rendered triangles as the native StintContact
 * solver. Coordinates here are east, up, south. Mesh positions are in meters.
 * The local support points below come from the actual fleet bake.
 */
const front = wheels[0][2],
  rear = wheels[2][2];
const axleX = wheels.map((wheel) => wheel[0]);
const skidBlocks = [
  [0, -2.819, 0.0847],
  [0, -1.382, 0.0486],
  [0, -0.85, 0.028],
  [0, -0.35, 0.028],
  [0, 0.1, 0.028],
  [-0.235, 0.629, 0.0227],
  [0.235, 0.629, 0.0227],
  [0, 1.15, 0.028],
  [0, 1.65, 0.028],
  [0, 1.781, 0.025],
  [-0.81, -0.38, 0.0446],
  [0.81, -0.38, 0.0446],
  [-0.89, 0.37, 0.0422],
  [0.89, 0.37, 0.0422],
  [-0.88, 1.29, 0.0484],
  [0.88, 1.29, 0.0484],
];
const cell = (v: number) => Math.floor(v * 0.25);
const key = (x: number, z: number) => x + 65536 * z;
const bound = (n: number, limit: number) => Math.min(limit, Math.max(-limit, n));

interface Triangle {
  x: number;
  y: number;
  z: number;
  ux: number;
  uz: number;
  vx: number;
  vz: number;
  dx: number;
  dz: number;
}

/** Cache the basis and transform into reusable registers during wheel probes. */
class Basis {
  x = 0;
  y = 0;
  z = 0;
  px = 0;
  py = 0;
  pz = 0;
  nx = 0;
  ny = 1;
  nz = 0;
  ch = 1;
  sh = 0;
  cp = 1;
  sp = 0;
  cb = 1;
  sb = 0;

  set(x: number, y: number, z: number, heading: number, pitch: number, bank: number) {
    this.px = x;
    this.py = y;
    this.pz = z;
    this.ch = Math.cos(heading);
    this.sh = Math.sin(heading);
    this.cp = Math.cos(pitch);
    this.sp = Math.sin(pitch);
    this.cb = Math.cos(bank);
    this.sb = Math.sin(bank);
    this.nx = -this.sh * this.sp * this.cb - this.ch * this.sb;
    this.nz = this.ch * this.sp * this.cb - this.sh * this.sb;
    this.ny = this.cp * this.cb;
  }

  at(across: number, along: number, up: number) {
    const lateral = this.cb * across - this.sb * up;
    const height = this.sb * across + this.cb * up;
    const travel = this.cp * along + this.sp * height;
    this.x = this.px + this.ch * lateral - this.sh * travel;
    this.z = this.pz + this.sh * lateral + this.ch * travel;
    this.y = this.py + this.cp * height - this.sp * along;
  }
}

export class RoadContact {
  private readonly cells = new Map<number, Triangle[]>();
  private readonly basis = new Basis();
  private readonly spring = new Basis();
  private readonly heights = new Float64Array(4);
  private hitY = 0;
  private slopeX = 0;
  private slopeZ = 0;

  constructor(group: Object3D) {
    group.traverse((node) => {
      const mesh = node as Mesh;
      const layer: number = node.userData.surface;
      if (!mesh.isMesh || !Number.isInteger(layer) || layer < 0 || layer > 3) return;
      const pos = mesh.geometry.getAttribute('position');
      const indices = mesh.geometry.index;
      const length = indices?.count ?? pos.count;
      for (let i = 0; i + 2 < length; i += 3) {
        const a = indices?.getX(i) ?? i;
        const b = indices?.getX(i + 1) ?? i + 1;
        const c = indices?.getX(i + 2) ?? i + 2;
        const x = pos.getX(a),
          y = pos.getY(a),
          z = pos.getZ(a);
        const ax = pos.getX(b) - x,
          ay = pos.getY(b) - y,
          az = pos.getZ(b) - z;
        const bx = pos.getX(c) - x,
          by = pos.getY(c) - y,
          bz = pos.getZ(c) - z;
        const det = ax * bz - az * bx;
        // Ignore vertical faces and the undersides of raised kerbs.
        if (Math.abs(det) <= 1e-8 || (layer === 3 && det > 0)) continue;
        const dx = (ay * bz - az * by) / det,
          dz = (ax * by - ay * bx) / det;
        if (!Number.isFinite(dx + dz + x + y + z) || dx * dx + dz * dz > 4) continue;
        const x0 = cell(x + Math.min(0, ax, bx)),
          x1 = cell(x + Math.max(0, ax, bx));
        const z0 = cell(z + Math.min(0, az, bz)),
          z1 = cell(z + Math.max(0, az, bz));
        if ((x1 - x0 + 1) * (z1 - z0 + 1) > 4096 || Math.max(Math.abs(x), Math.abs(z)) > 100_000) continue;
        const tri = { x, y, z, ux: bz / det, uz: -bx / det, vx: -az / det, vz: ax / det, dx, dz };
        for (let iz = z0; iz <= z1; iz++) {
          for (let ix = x0; ix <= x1; ix++) {
            const hash = key(ix, iz);
            const bucket = this.cells.get(hash);
            if (bucket) bucket.push(tri);
            else this.cells.set(hash, [tri]);
          }
        }
      }
    });
  }

  /** Pick a deck first, then the highest visible layer on the same deck. */
  private probe(x: number, y: number, z: number) {
    const bucket = this.cells.get(key(cell(x), cell(z)));
    if (!bucket) return false;
    let best = 2.75;
    let hit = false;
    for (const t of bucket) {
      const dx = x - t.x,
        dz = z - t.z;
      const u = dx * t.ux + dz * t.uz,
        v = dx * t.vx + dz * t.vz;
      if (u < -1e-7 || v < -1e-7 || u + v > 1.0000001) continue;
      const height = t.y + t.dx * dx + t.dz * dz;
      const distance = Math.abs(height - y);
      if (distance > 2.75) continue;
      if (hit && Math.abs(height - this.hitY) < 0.24 ? height <= this.hitY : distance >= best) continue;
      best = distance;
      this.hitY = height;
      this.slopeX = t.dx;
      this.slopeZ = t.dz;
      hit = true;
    }
    return hit;
  }

  private support(f: Basis) {
    return (this.hitY - f.y) / Math.max(0.55, f.ny - f.nx * this.slopeX - f.nz * this.slopeZ);
  }

  /** Returns an independent rendering pose. Never mutate the shared race frame. */
  fit(car: VenueCarPose, reducedMotion?: boolean): VenueCarPose;
  fit(car: CarState, reducedMotion?: boolean): CarState;
  fit(car: CarState & Partial<VenueCarPose>, reducedMotion = false): CarState & Partial<VenueCarPose> {
    if (!this.cells.size || !car.visible) return car;
    const { x, z } = car;
    let { y, pitch, roll: bank } = car;
    const heading = (car.heading * Math.PI) / 180;
    const f = this.basis;
    const h = this.heights;
    for (let pass = 0; pass < 3; pass++) {
      f.set(x, y, z, heading, pitch, bank);
      let hits = 0,
        mask = 0,
        offset = 0;
      for (let i = 0; i < 4; i++) {
        f.at(axleX[i], i < 2 ? front : rear, 0);
        if (!this.probe(f.x, f.y, f.z)) continue;
        offset += this.hitY - f.y;
        hits++;
        mask |= 1 << i;
        h[i] = this.support(f);
      }
      if (hits < 2) {
        if (this.probe(x, y, z)) y = this.hitY;
        else y += offset;
        break;
      }
      if (hits < 4) {
        // Infer the missing corner's height from the other axle's camber.
        for (let i = 0; i < 4; i++) {
          if (mask & (1 << i)) continue;
          if (hits === 3) h[i] = h[i ^ 1] + ((h[i ^ 2] - h[i ^ 3]) * axleX[i]) / axleX[i ^ 2];
          else h[i] = mask === 3 || mask === 12 ? h[i ^ 2] : h[i ^ 1];
        }
      }
      const hFront = 0.5 * (h[0] + h[1]),
        hRear = 0.5 * (h[2] + h[3]);
      const grade = (hFront - hRear) / (rear - front);
      const camber = 0.25 * ((h[1] - h[0]) / axleX[1] + (h[3] - h[2]) / axleX[3]);
      const heave = (hFront + front * grade) / Math.max(0.7, f.ny);
      y += heave;
      pitch = bound(pitch + Math.atan(grade) / f.cb, 0.55);
      bank = bound(bank + Math.atan(camber), 0.65);
      if (Math.abs(heave) < 0.0001 && Math.abs(grade) + Math.abs(camber) < 0.0001) break;
    }

    // Account for ride-height drop, longitudinal braking and lateral loading.
    const speed = (car.speedKPH ?? 0) / 3.6;
    const pressure = Math.min(1, speed / 93) ** 2;
    const load = chassisLoad(car, reducedMotion);
    const [dive, roll] = load;
    // The browser rig is a single transform. Mount suspension first and
    // probe the 16 skid points once, using the actual rendered attitude.
    const surfaceBank = bank;
    if (car.drawnPosition) {
      pitch = bound(pitch - 0.0085 * dive, 0.55);
      bank = bound(bank + 0.011 * roll, 0.65);
      y -= 0.0079 * pressure;
    }
    f.set(x, y, z, heading, pitch, bank);
    const spring = this.spring;
    if (!car.drawnPosition) spring.set(0, -0.0079 * pressure, 0, 0, -0.0085 * dive, 0.011 * roll);
    let rise = 0;
    for (const vertex of skidBlocks) {
      if (car.drawnPosition) f.at(vertex[0], vertex[1], vertex[2]);
      else {
        // In raw survey audits the sprung body is relative to the unsprung frame.
        spring.at(vertex[0], vertex[1], vertex[2]);
        f.at(spring.x, spring.z, spring.y);
      }
      if (this.probe(f.x, f.y, f.z)) rise = Math.max(rise, this.hitY + 0.002 - f.y);
    }
    f.py += rise;
    const travel: [number, number, number, number] = [0, 0, 0, 0];
    const bump = this.seatWheels(f, car, travel);
    if (bump > 0.0005) {
      f.py += bump;
      this.seatWheels(f, car, travel);
    }
    return {
      ...car,
      y: f.py,
      pitch,
      roll: bank,
      bank: surfaceBank,
      wheelTravel: travel,
      chassisLoad: load,
      drawnPosition: [x, f.py, z],
    };
  }

  /** Offline audit: signed gaps to the nearest contact patch and the lowest
   * point of the underbody. Undefined means the survey has no face there. */
  inspect(car: CarState) {
    const f = this.basis;
    f.set(car.x, car.y, car.z, (car.heading * Math.PI) / 180, car.pitch, car.roll);
    const gaps: (number | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      const steer = i < 2 ? frontAngle(car, i === 0 ? -1 : 1) : 0;
      const shoulder = i < 2 ? 0.117 : 0.1565;
      let gap = Infinity;
      for (let side = -1; side <= 1; side++) {
        f.at(
          axleX[i] + side * shoulder * Math.cos(steer),
          (i < 2 ? front : rear) - side * shoulder * Math.sin(steer),
          car.wheelTravel?.[i] ?? 0,
        );
        if (this.probe(f.x, f.y, f.z)) gap = Math.min(gap, f.y - this.hitY);
      }
      gaps.push(Number.isFinite(gap) ? gap : undefined);
    }
    let floor = Infinity;
    for (const [x, z, y] of skidBlocks) {
      f.at(x, z, y);
      if (this.probe(f.x, f.y, f.z)) floor = Math.min(floor, f.y - this.hitY);
    }
    return { gaps, floor: Number.isFinite(floor) ? floor : undefined };
  }

  private seatWheels(f: Basis, car: CarState, travel: number[]) {
    let bump = 0;
    for (let i = 0; i < 4; i++) {
      const steer = i < 2 ? frontAngle(car, i === 0 ? -1 : 1) : 0;
      const shoulder = i < 2 ? 0.117 : 0.1565;
      const wx = shoulder * Math.cos(steer),
        wz = -shoulder * Math.sin(steer);
      travel[i] = 0;
      for (let pass = 0; pass < 3; pass++) {
        let demand = -Infinity,
          depth = 0;
        for (let side = -1; side <= 1; side++) {
          f.at(axleX[i] + side * wx, (i < 2 ? front : rear) + side * wz, travel[i]);
          if (!this.probe(f.x, f.y, f.z)) continue;
          depth = Math.max(depth, this.hitY - f.y);
          demand = Math.max(demand, this.support(f));
        }
        if (!Number.isFinite(demand)) {
          travel[i] = 0;
          break;
        }
        if (pass === 0 || (pass === 1 && demand > 0.0005 && travel[i] < 0.09)) {
          travel[i] = bound(travel[i] + demand, 0.09);
        } else {
          bump = Math.max(bump, depth);
          break;
        }
      }
    }
    return bump;
  }
}
