import {
  Matrix4, StorageBufferAttribute, Vector2, type InstancedBufferAttribute, type Node, type WebGPURenderer,
} from 'three/webgpu';
import {
  atomicAdd, atomicLoad, atomicStore, Break, Continue, float, Fn, If, instanceIndex, Loop,
  mat4, storage, uint, uniform, vec3, vec4,
} from 'three/tsl';
import { driver32 } from '@stint/replay-core/skid';
import type { CarState } from '@stint/replay-core/types';
import { getCarMatrix } from '../cars/pose';

export const maxSparks = 96, maxCars = 24, dropsPerCar = 56, maxSpray = maxCars * dropsPerCar;
const stride = 6;

interface Slots {
  start: InstancedBufferAttribute;
  end: InstancedBufferAttribute;
  plume: InstancedBufferAttribute;
  detail: InstancedBufferAttribute;
}

/** Consume all seven draws per candidate, including particles that have not launched. */
function generator(seed: Node<'uint'>) {
  const state = seed.toVar();
  return () => {
    state.assign(state.mul(uint(1664525)).add(uint(1013904223)));
    return float(state.shiftRight(uint(8))).div(16777216).toVar();
  };
}

/** The input is compacted on the CPU by distance, visibility and weather.
 * A 24-float record stores four pose columns, odometer cell + remainder
 * (to preserve precision late in a race), speed, and the two halves of driver32. */
export class VfxCompute {
  private readonly records = new StorageBufferAttribute(maxCars * stride, 4);
  private readonly counter = new StorageBufferAttribute(new Uint32Array(1), 1);
  private readonly pose = new Matrix4();
  private readonly count = uniform(0, 'uint');
  private readonly phase = uniform(0);
  private readonly tick = uniform(0, 'uint');
  private readonly wind = uniform(new Vector2());
  private readonly wet = uniform(0);
  private readonly sparkCompute;
  private readonly sprayCompute;

  constructor(private renderer: WebGPURenderer, slots: Slots) {
    const cars = storage(this.records, 'vec4').toReadOnly();
    const counter = storage(this.counter, 'uint').toAtomic().element(0);
    const start = storage(slots.start, 'vec4'), end = storage(slots.end, 'vec4');
    const plume = storage(slots.plume, 'vec4'), detail = storage(slots.detail, 'vec4');

    const input = (i: Node<'uint'>) => {
      const offset = i.mul(uint(stride));
      const read = (k: number) => cars.element(offset.add(uint(k)));
      const pose = mat4(read(0), read(1), read(2), read(3));
      const speed = read(4).x, cell = uint(read(4).y), remainder = read(4).z;
      const driver = uint(read(5).x).add(uint(read(5).y).shiftLeft(uint(16)));
      return { pose, speed, cell, remainder, seed: driver.mul(uint(2654435761)) };
    };

    // Preserve native driver and candidate priority under the global cap. A single
    // ordered writer avoids races between drivers whose bursts fill the last slot.
    this.sparkCompute = Fn(() => {
      atomicStore(counter, uint(0));
      Loop({ start: 0, end: this.count, type: 'uint' }, ({ i }) => {
        const { pose, speed, seed, cell, remainder } = input(i);
        const draw = generator(seed.add(cell.mul(uint(2246822519))));
        const distance = remainder.sub(draw().mul(35).add(5));
        const length = draw().mul(20).add(11);
        If(distance.lessThan(0).or(distance.greaterThanEqual(length.add(30))), () => { Continue(); });
        const pressure = speed.sub(67).div(14).saturate().mul(draw().mul(.45).add(.55));
        Loop({ start: 0, end: uint(pressure.mul(108)), type: 'uint' }, () => {
          If(atomicLoad(counter).greaterThanEqual(uint(maxSparks)), () => { Break(); });
          const age = distance.sub(length.mul(draw())).div(speed);
          const life = draw().mul(.18).add(.065);
          const drift = draw().sub(.5).mul(16), lift = draw().mul(4.4).add(.4);
          const slip = speed.mul(draw().mul(.46).add(.18)), width = draw().mul(.008).add(.004);
          const shutter = draw().mul(.005).add(.002);
          If(age.lessThanEqual(0).or(age.greaterThanEqual(life)), () => { Continue(); });
          const slot = atomicAdd(counter, uint(1)).toVar();
          const heat = age.div(life).oneMinus();
          const point = (t: Node<'float'>) => {
            const fall = lift.mul(t).sub(t.mul(t).mul(4.905));
            const height = fall.max(fall.mul(-.36)).add(.024);
            const back = slip.mul(t).add(speed.sub(slip).mul(t).mul(t).mul(1.5));
            return pose.mul(vec4(drift.mul(t.add(.023)), height, back.add(1.76), 1)).xyz;
          };
          start.element(slot).assign(vec4(point(age.sub(shutter).max(0)), width.mul(heat.mul(.75).add(.25))));
          end.element(slot).assign(vec4(point(age), heat));
        });
      });
      // Vertices in unused slots are clipped, without a synchronous count readback.
      Loop({ start: atomicLoad(counter), end: maxSparks, type: 'uint' }, ({ i }) => {
        start.element(i).assign(vec4(0));
        end.element(i).assign(vec4(0));
      });
    })().compute(1, [1]).setName('Stint titanium');

    this.sprayCompute = Fn(() => {
      const i = instanceIndex.div(uint(dropsPerCar)), k = instanceIndex.mod(uint(dropsPerCar));
      const { speed, pose, seed } = input(i);
      const clock = this.phase.add(float(k).div(dropsPerCar));
      const age = clock.fract();
      const draw = generator(seed.add(k.add(uint(1)).mul(uint(2246822519))).add(this.tick).add(uint(clock.floor())));
      const slide = draw().sub(.5).mul(age.mul(3.8).add(.16));
      const spin = draw().mul(2 * Math.PI);
      const radius = age.mul(draw().mul(1.28).add(1.4)).add(.085);
      const side = k.mod(uint(2)).equal(uint(1)).select(-1, 1).mul(age.mul(.46).add(.77)).add(slide);
      const back = speed.mul(age.mul(.11).add(age.mul(age).mul(.21))).add(1.72);
      const height = draw().mul(1.9).add(.9).mul(age).add(.07);
      const center = pose.mul(vec4(side, height, back, 1)).xyz;
      const wind = vec3(this.wind.x, 0, this.wind.y).mul(age).mul(.15);
      const strength = this.wet.mul(speed.sub(7).div(50).saturate());
      const alpha = strength.mul(.34).mul(age.mul(age).oneMinus());
      plume.element(instanceIndex).assign(vec4(center.add(wind), radius));
      detail.element(instanceIndex).assign(vec4(alpha, spin.cos(), spin.sin(), draw()));
    })().compute(maxSpray).setName('Stint tyre spray');
  }

  dispatch(cars: CarState[], time: number, wet: number, wind: Vector2) {
    if (!cars.length) return;
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i], offset = i * stride, id = driver32(car.driver.id);
      getCarMatrix(car, this.pose).toArray(this.records.array, offset * 4);
      this.records.setXYZW(offset + 4, (car.speedKPH ?? 0) / 3.6, Math.floor(car.distance / 104), car.distance % 104, 0);
      this.records.setXYZW(offset + 5, id & 65535, id >>> 16, 0, 0);
    }
    this.records.needsUpdate = true;
    this.count.value = cars.length;
    // Split the clock before converting to f32 to preserve sub-frame motion
    // near the end of long races, including the exact RNG tick boundary.
    const clock = time * 1.8;
    this.phase.value = clock - Math.floor(clock);
    this.tick.value = Math.floor(clock) >>> 0;
    this.wind.value.copy(wind);
    this.wet.value = wet;
    this.sprayCompute.count = cars.length * dropsPerCar;
    this.renderer.compute(wet > .05 ? this.sprayCompute : this.sparkCompute);
  }

  dispose() {
    this.sparkCompute.dispose();
    this.sprayCompute.dispose();
    this.records.dispose();
    this.counter.dispose();
  }
}
