import {
  AdditiveBlending, BufferAttribute, DoubleSide, Group, InstancedBufferAttribute, InstancedBufferGeometry,
  Matrix4, Mesh, MeshBasicNodeMaterial, StorageInstancedBufferAttribute, type Texture, type Node,
  Vector2, Vector3, type WebGPURenderer,
} from 'three/webgpu';
import {
  attribute, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, float, mix, mod, positionGeometry,
  smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import type { CarState, Track } from '@stint/replay-core/types';
import { driver32, SkidContact, skidEligible, SkidRandom } from '@stint/replay-core/skid';
import { getCarMatrix } from '../cars/pose';
import { preserveSurface } from './transparent';
import { capabilitiesOf } from '../core/capabilities';
import { isSheltered, type RaceCamera } from './camera';
import { dropsPerCar, maxCars, maxSparks, maxSpray, VfxCompute } from './vfxCompute';
export { skidScrape } from '@stint/replay-core/skid';

const maxRain = 4608;

function quads() {
  const g = new InstancedBufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([
    -1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0,
  ]), 3));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  return g;
}

function slots(g: InstancedBufferGeometry, name: string, count: number, gpu: boolean) {
  const source = gpu ? new StorageInstancedBufferAttribute(count, 4)
    : new InstancedBufferAttribute(new Float32Array(count * 4), 4);
  g.setAttribute(name, source);
  return source;
}

function batch(geometry: InstancedBufferGeometry, material: MeshBasicNodeMaterial) {
  preserveSurface(material);
  material.transparent = true;
  material.depthWrite = false;
  material.side = DoubleSide;
  material.forceSinglePass = true;
  material.fog = false;
  geometry.instanceCount = 0;
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 200;
  return mesh;
}

function screenRibbonNode(a: Node<'vec3'>, b: Node<'vec3'>, width: Node<'float'>, height: Node<'float'>) {
  const tail = cameraProjectionMatrix.mul(vec4(a, 1)), head = cameraProjectionMatrix.mul(vec4(b, 1));
  const axis = head.xy.mul(tail.w).sub(tail.xy.mul(head.w));
  const right = vec2(axis.y.negate().add(1e-9), axis.x).normalize();
  const point = mix(tail, head, positionGeometry.y);
  const physical = cameraProjectionMatrix.mul(vec4(0, width, 0, 0)).y;
  const waist = physical.max(point.w.mul(1.25).div(height));
  return vec4(point.xy.add(right.mul(positionGeometry.x).mul(waist)), point.zw);
}

function streaks(gpu: boolean) {
  const geometry = quads();
  const seeds = slots(geometry, 'seed', maxRain, gpu);
  const random = new SkidRandom();
  for (let i = 0; i < maxRain; i++) seeds.setXYZW(i, random.draw(), random.draw(), random.draw(), random.draw());
  const u = {
    time: uniform(0), height: uniform(1), dark: uniform(0),
    travel: uniform(new Vector3()), wind: uniform(new Vector2()),
  };
  const material = new MeshBasicNodeMaterial();
  const seed = attribute('seed', 'vec4');
  const speed = vec3(u.wind.x, seed.w.mul(-6).sub(10), u.wind.y);
  const extent = vec3(32, 20, 32);
  const world = mod(seed.xyz.mul(extent).add(speed.mul(u.time)).sub(cameraPosition), extent).sub(extent.mul(.5));
  const eye = cameraViewMatrix.mul(vec4(world, 0)).xyz;
  const drag = speed.sub(u.travel).mul(seed.z.mul(.006).add(.005));
  const streak = cameraViewMatrix.mul(vec4(drag, 0)).xyz;
  material.vertexNode = screenRibbonNode(eye.sub(streak), eye, float(.0018), u.height);
  const fade = varying(smoothstep(.7, 2, eye.z.negate()).mul(smoothstep(10, 16, world.length()).oneMinus()));
  const p = varying(positionGeometry.xy);
  const edge = p.x.abs().oneMinus().mul(p.y.mul(.72).add(.28));
  const color = mix(vec3(.85, .91, 1), vec3(.45, .58, .78), u.dark);
  material.outputNode = vec4(color, fade.mul(edge).mul(.5));
  return { mesh: batch(geometry, material), u };
}

function sparks(gpu: boolean, height: Node<'float'>) {
  const geometry = quads();
  const start = slots(geometry, 'start', maxSparks, gpu), end = slots(geometry, 'end', maxSparks, gpu);
  const material = new MeshBasicNodeMaterial({ blending: AdditiveBlending });
  const first = attribute('start', 'vec4'), last = attribute('end', 'vec4');
  const a = cameraViewMatrix.mul(vec4(first.xyz, 1)).xyz;
  const b = cameraViewMatrix.mul(vec4(last.xyz, 1)).xyz;
  const ribbon = screenRibbonNode(a, b, first.w, height);
  material.vertexNode = first.w.greaterThan(0).select(ribbon, vec4(2, 2, 2, 1));
  const heat = varying(last.w);
  const p = varying(positionGeometry.xy);
  const glow = p.x.abs().oneMinus().mul(p.y.mul(.8).add(.2));
  const tint = heat.lessThan(.32).select(vec3(255, 105, 20),
    heat.lessThan(.70).select(vec3(255, 173, 54), vec3(255, 245, 186))).div(255);
  material.outputNode = vec4(tint.mul(heat.mul(1.8).add(1)), heat.mul(glow));
  return { start, end, mesh: batch(geometry, material) };
}

function spray(gpu: boolean, noise: Texture, dark: Node<'float'>) {
  const geometry = quads();
  const plume = slots(geometry, 'plume', maxSpray, gpu), detail = slots(geometry, 'detail', maxSpray, gpu);
  const material = new MeshBasicNodeMaterial();
  const p = attribute('plume', 'vec4'), d = attribute('detail', 'vec4');
  const eye = cameraViewMatrix.mul(vec4(p.xyz, 1));
  const local = vec2(positionGeometry.x, positionGeometry.y.mul(2).sub(1));
  const x = local.x, y = local.y.mul(.74);
  const turn = vec2(x.mul(d.y).sub(y.mul(d.z)), x.mul(d.z).add(y.mul(d.y)));
  material.vertexNode = cameraProjectionMatrix.mul(vec4(eye.xy.add(turn.mul(p.w)), eye.zw));
  const strength = varying(d.x.mul(smoothstep(.75, 2.2, eye.z.negate())));
  const uv = varying(local.mul(.028).add(vec2(d.w, d.w.mul(.35))));
  const map = texture(noise), center = varying(local);
  const mist = map.sample(uv).r.mul(.52).add(map.sample(uv.mul(3.1)).r.mul(.28))
    .add(map.sample(uv.mul(12.7)).r.mul(.20));
  const edge = center.dot(center).oneMinus().saturate().mul(smoothstep(.22, .85, mist));
  material.outputNode = vec4(mix(vec3(.72, .76, .83), vec3(.20, .23, .32), dark), strength.mul(edge));
  return { plume, detail, mesh: batch(geometry, material) };
}

/** No history-dependent emitters. Every contact, droplet and patch of spray is
 * determined by the race timestamp and driver odometer. Paused frames freeze. */
export class RaceEffects {
  readonly group = new Group();
  private readonly rain;
  private readonly fire;
  private readonly mist;
  private readonly compute?: VfxCompute;
  private readonly pose = new Matrix4();
  private readonly point = new Vector3();
  private readonly direction = new Vector3();
  private readonly random = new SkidRandom();
  private readonly skid = new SkidContact();
  private readonly active: CarState[] = [];

  constructor(noise: Texture, renderer: WebGPURenderer, private track: Track) {
    const gpu = capabilitiesOf(renderer).compute;
    this.rain = streaks(gpu);
    this.fire = sparks(gpu, this.rain.u.height);
    this.mist = spray(gpu, noise, this.rain.u.dark);
    if (gpu) this.compute = new VfxCompute(renderer, { ...this.fire, ...this.mist });
    this.group.add(this.rain.mesh, this.fire.mesh, this.mist.mesh);
  }

  private contact(car: CarState) {
    const { mesh, start, end } = this.fire;
    const contact = this.skid.sample(car);
    if (!contact) return;
    const { speed, distance, length, pressure, rng } = contact;
    for (let k = 0; k < Math.floor(108 * pressure) && mesh.geometry.instanceCount < maxSparks; k++) {
      const age = (distance - length * rng.draw()) / speed, life = .065 + .18 * rng.draw();
      const drift = (rng.draw() - .5) * 16, lift = .4 + 4.4 * rng.draw();
      const slip = speed * (.18 + .46 * rng.draw()), width = .004 + .008 * rng.draw();
      const shutter = .002 + .005 * rng.draw();
      if (age <= 0 || age >= life) continue;
      const i = mesh.geometry.instanceCount++;
      const heat = 1 - age / life;
      for (let part = 0; part < 2; part++) {
        const t = part ? age : Math.max(0, age - shutter);
        const h = lift * t - 4.905 * t * t;
        const back = slip * t + (speed - slip) * t * t * 1.5;
        const p = this.point.set(drift * (t + .023), .024 + Math.max(h, -.36 * h), 1.76 + back).applyMatrix4(this.pose);
        if (part) end.setXYZW(i, p.x, p.y, p.z, heat);
        else start.setXYZW(i, p.x, p.y, p.z, width * (.25 + .75 * heat));
      }
    }
  }

  private wake(car: CarState, speed: number, time: number, wet: number, wind: Vector2) {
    if (speed < 7) return;
    const { plume, detail, mesh } = this.mist;
    const strength = wet * Math.min(1, (speed - 7) / 50);
    const seed = Math.imul(driver32(car.driver.id), 2654435761);
    for (let k = 0; k < dropsPerCar && mesh.geometry.instanceCount < maxSpray; k++) {
      const clock = time * 1.8 + k / dropsPerCar;
      const age = clock % 1;
      const rng = this.random;
      rng.state = seed + Math.imul(k + 1, 2246822519) + Math.floor(clock);
      const slide = (rng.draw() - .5) * (.16 + age * 3.8);
      const spin = rng.draw() * Math.PI * 2;
      const radius = .085 + age * (1.4 + 1.28 * rng.draw());
      const side = (k % 2 ? -1 : 1) * (.77 + .46 * age) + slide;
      const back = 1.72 + speed * (.11 * age + .21 * age * age);
      const p = this.point.set(side, .07 + (.9 + 1.9 * rng.draw()) * age, back).applyMatrix4(this.pose);
      const i = mesh.geometry.instanceCount++;
      plume.setXYZW(i, p.x + wind.x * age * .15, p.y, p.z + wind.y * age * .15, radius);
      detail.setXYZW(i, .34 * strength * (1 - age ** 2), Math.cos(spin), Math.sin(spin), rng.draw());
    }
  }

  update(cars: CarState[], hero: CarState, view: RaceCamera, time: number,
    wet: number, wind: Vector2, night: number, height: number, reduced: boolean, sheltered: boolean) {
    this.group.visible = !reduced;
    const { active, fire, mist } = this;
    const { u, mesh: rain } = this.rain;
    fire.mesh.geometry.instanceCount = mist.mesh.geometry.instanceCount = 0;
    if (reduced) {
      active.length = rain.geometry.instanceCount = 0;
      return;
    }
    u.time.value = time;
    u.dark.value = night;
    u.height.value = height;
    u.wind.value.copy(wind);
    u.travel.value.copy(view.forward).multiplyScalar(view.lens === 'trackside' ? 0 : (hero.speedKPH ?? 0) / 3.6);
    rain.geometry.instanceCount = sheltered ? 0 : Math.round(wet * maxRain);
    rain.visible = rain.geometry.instanceCount > 0;

    let count = 0;
    const spray = wet > .05, eye = view.camera.position;
    this.direction.subVectors(view.target, eye);
    if (!spray && view.lens !== 'onboard' && skidEligible(hero, wet, this.track)) active[count++] = hero;
    for (let i = 0; i < cars.length && count < maxCars; i++) {
      const car = cars[i];
      if (!car.visible || car.onCircuit === false) continue;
      const delta = this.point.set(car.x, car.y, car.z).sub(eye);
      if (spray) {
        if (sheltered || car.opacity < .7 || delta.lengthSq() >= 145 ** 2 || (car.speedKPH ?? 0) / 3.6 < 7) continue;
        if (view.lens !== 'aerial' && isSheltered(this.track, car)) continue;
      } else {
        if (car.driver.id === hero.driver.id || delta.lengthSq() >= 120 ** 2 || delta.dot(this.direction) <= 0) continue;
        if (!skidEligible(car, wet, this.track)) continue;
      }
      active[count++] = car;
    }
    active.length = count;
    if (this.compute) {
      this.compute.dispatch(active, time, wet, wind);
      if (spray) mist.mesh.geometry.instanceCount = active.length * dropsPerCar;
      else if (active.length) fire.mesh.geometry.instanceCount = maxSparks;
    } else {
      for (let i = 0; i < count; i++) {
        if (!spray && fire.mesh.geometry.instanceCount === maxSparks) break;
        const car = active[i];
        getCarMatrix(car, this.pose);
        if (spray) this.wake(car, (car.speedKPH ?? 0) / 3.6, time, wet, wind);
        else this.contact(car);
      }
      if (fire.mesh.geometry.instanceCount) fire.start.needsUpdate = fire.end.needsUpdate = true;
      if (mist.mesh.geometry.instanceCount) mist.plume.needsUpdate = mist.detail.needsUpdate = true;
    }
    fire.mesh.visible = fire.mesh.geometry.instanceCount > 0;
    mist.mesh.visible = mist.mesh.geometry.instanceCount > 0;
  }

  dispose() {
    this.active.length = 0;
    this.compute?.dispose();
    for (const mesh of [this.fire.mesh, this.rain.mesh, this.mist.mesh]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.group.removeFromParent();
  }
}
