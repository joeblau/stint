import { Euler, Matrix4, Vector3 } from 'three/webgpu';
import { steeringAngles } from '@stint/replay-core/road';
import type { CarState } from '@stint/replay-core/types';

/** Hard points are in the same axle-centered, Y-up, nose -Z frame as CarModel.swift. */
export const wheels = [
  [-0.807, 0.361, -1.691],
  [0.807, 0.361, -1.691],
  [-0.773, 0.359, 1.714],
  [0.773, 0.359, 1.714],
] as const;
export const flapHinge = [0, 0.922, 2.181] as const;
export const wheelRadius = 0.359;
const limit = (35 * Math.PI) / 180;
const trackRatio = 0.93 / 2.85;
const attitude = new Euler(0, 0, 0, 'YXZ');
const wheel = new Matrix4();
const flap = new Matrix4();
const size = new Vector3();
const mirrored = new Matrix4().makeRotationY(Math.PI);

type Pose = Pick<CarState, 'heading' | 'pitch' | 'roll' | 'x' | 'y' | 'z'>;

/** Same transform for geometry, mounted cameras, and atmosphere effects. Positive bank raises the right tyre. */
export function getCarMatrix(car: Pose, target: Matrix4, scale = 1) {
  attitude.set(car.pitch, (-car.heading * Math.PI) / 180, car.roll, 'YXZ');
  target.makeRotationFromEuler(attitude).setPosition(car.x, car.y, car.z);
  if (scale !== 1) target.scale(size.setScalar(scale));
  return target;
}

/** Steering is the negative of the right-handed heading change on Stint's road. */
export function frontAngle(car: Pick<CarState, 'frontLeft' | 'frontRight' | 'steering'>, side: -1 | 1) {
  const slope = Math.tan(car.steering);
  const angle =
    (side < 0 ? car.frontLeft : car.frontRight) ?? Math.atan(slope / Math.max(0.5, 1 + side * trackRatio * slope));
  return Math.min(limit, Math.max(-limit, angle));
}

export function wheelMatrix(
  car: Pick<CarState, 'distance' | 'steering' | 'frontLeft' | 'frontRight' | 'wheelTravel'>,
  chassis: Matrix4,
  index: number,
  target: Matrix4,
  visual?: Articulation,
) {
  const left = index % 2 === 0;
  const yaw = index >= 2 ? 0 : visual ? (left ? visual.left : visual.right) : frontAngle(car, left ? -1 : 1);
  // Reduce before GPU conversion so long races do not lose phase precision. No incremental rotation on seek.
  const spin = -((car.distance / wheelRadius) % (Math.PI * 2));
  const [x, y, z] = wheels[index];
  wheel.makeRotationFromEuler(attitude.set(spin, yaw, 0, 'YXZ'));
  if (left) wheel.multiply(mirrored);
  wheel.setPosition(x, y + Math.max(-0.09, Math.min(0.09, car.wheelTravel?.[index] ?? 0)), z);
  return target.multiplyMatrices(chassis, wheel);
}

export function flapMatrix(open: boolean | number, chassis: Matrix4, target: Matrix4) {
  // Mesh is authored in the closed position relative to the wing's trailing edge.
  flap.makeRotationX((Number(open) * Math.PI) / 6).setPosition(...flapHinge);
  return target.multiplyMatrices(chassis, flap);
}

type Input = Pick<CarState, 'frontLeft' | 'frontRight' | 'steering' | 'drs'>;
type Heading = Pick<CarState, 'x' | 'z' | 'heading'>;

/** Symmetric samples avoid one-sided turn spikes as a recording crosses north. */
export function estimateSteering(sample: (time: number) => Heading, time: number) {
  const before = sample(time - 0.18),
    after = sample(time + 0.18);
  const distance = Math.hypot(after.x - before.x, after.z - before.z);
  const turn = ((((after.heading - before.heading + 540) % 360) - 180) * Math.PI) / 180;
  return steeringAngles(distance > 0.05 ? turn / distance : 0);
}

const gain = (angle: number) => Math.max(-limit, Math.min(limit, angle * 1.8));
function smooth(elapsed: number, duration: number) {
  const t = Math.min(1, Math.max(0, elapsed / duration));
  return t * t * (3 - 2 * t);
}

/** Replay seconds drive the independent steering and wing interpolators. */
export class Articulation {
  left = 0;
  right = 0;
  flap = 0;
  private sampled = -Infinity;
  private started = -Infinity;
  private changed = -Infinity;
  private previous = -Infinity;
  private fromLeft = 0;
  private fromRight = 0;
  private fromFlap = 0;
  private toLeft = 0;
  private toRight = 0;
  private toFlap = 0;

  update(car: Input, time: number, playing: boolean, sample?: (time: number) => Heading) {
    const delta = time - this.previous;
    const snap = !playing || delta <= 0 || delta >= 0.5;
    this.previous = time;
    if (snap || time - this.sampled >= 0.05 - 1e-8) {
      const angles = sample ? estimateSteering(sample, time) : car;
      const left = gain(frontAngle(angles, -1)),
        right = gain(frontAngle(angles, 1));
      if (snap || left !== this.toLeft || right !== this.toRight) {
        this.fromLeft = snap ? left : this.left;
        this.fromRight = snap ? right : this.right;
        this.toLeft = left;
        this.toRight = right;
        this.started = time;
      }
      this.sampled = time;
    }
    const flap = car.drs ? 1 : 0;
    if (snap || flap !== this.toFlap) {
      this.changed = time;
      this.fromFlap = snap ? flap : this.flap;
      this.toFlap = flap;
    }
    const steer = smooth(time - this.started, 0.08);
    this.left = this.fromLeft + steer * (this.toLeft - this.fromLeft);
    this.right = this.fromRight + steer * (this.toRight - this.fromRight);
    this.flap = this.fromFlap + smooth(time - this.changed, 0.22) * (this.toFlap - this.fromFlap);
    return this;
  }
}
