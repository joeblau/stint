import { Box3, MathUtils, Matrix4, PerspectiveCamera, Raycaster, Vector2, Vector3 } from 'three/webgpu';
import type { Camera, CarState, Film, Track } from '@stint/replay-core/types';
import { sampleRoad } from '@stint/replay-core/road';
import { getCarMatrix, wheelRadius } from '../cars/pose';
import { filmStart, shotAt, shotCodes } from './edits';
import { CameraLog } from './camera-log';
import { FreeOrbitController } from './orbit';
import { chassisLoad, roadFor, type MiamiRoad, type VenueCarPose } from './road';
import { sustainedStraight } from '@stint/replay-core/skid';

export const mountWeight = (bank: number) => MathUtils.smoothstep(Math.abs(bank), 0.035, 0.07);
export const mountLean = (bank: number) => bank * mountWeight(bank);
export const cameraRoll = (bank: number) => -MathUtils.radToDeg(bank);
type Pose = CarState & Partial<VenueCarPose>;

const { clamp, degToRad, radToDeg, euclideanModulo: wrap } = MathUtils;
const vertical = new Vector3(0, 1, 0);
type Tower = { s: number; eye: Vector3 };
const towerSets = new WeakMap<MiamiRoad, Tower[]>();
type Lens = Exclude<Camera, 'film' | 'map'>;

/** The Monaco and Madrid tunnels use intervals on the main racing surface.
 * Yas Marina drops its separate pit exit lane below the track. */
export function isSheltered(track: Track, car: CarState) {
  if (car.inPit) {
    return track.id === 'yasmarina' && car.y + 4 < sampleRoad(track, car.s).y;
  }
  return !!track.tunnels?.some(({ from, to }) =>
    from <= to ? car.s >= from && car.s < to : car.s >= from || car.s < to,
  );
}

function nearKerb(track: Track, s: number, side: number, height: number) {
  const point = sampleRoad(track, s);
  const p = sampleRoad(track, s, side * (point.halfWidth - 0.45));
  return new Vector3(p.x, p.y + height, p.z);
}

/** Retain each TV camera's station and side, moving it just inside the safety
 * fence to avoid trackside buildings. Fill sparse stretches, as in MiamiRoad. */
function broadcastTowers(track: Track, road: MiamiRoad) {
  const anchors = track.cameras
    .map(({ position: [x, , z] }) => {
      let closest = Infinity,
        s = 0;
      for (const p of track.points) {
        const d = (p.x - x) ** 2 + (p.z - z) ** 2;
        if (d < closest) {
          closest = d;
          s = p.s;
        }
      }
      const p = sampleRoad(track, s);
      const yaw = degToRad(p.heading);
      const side = (x - p.x) * Math.cos(yaw) + (z - p.z) * Math.sin(yaw) >= 0 ? 1 : -1;
      return { s, side };
    })
    .sort((a, b) => a.s - b.s);
  if (anchors.length < 3) {
    anchors.length = 0;
    for (let s = 0; s < track.length; s += 150) {
      anchors.push({ s, side: sampleRoad(track, s).curvature >= 0 ? -1 : 1 });
    }
  }
  const towers: Tower[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i],
      b = anchors[(i + 1) % anchors.length];
    const span = wrap(b.s - a.s, track.length);
    const count = Math.max(1, Math.ceil(span / 120));
    for (let j = 0; j < count; j++) {
      const s = wrap(a.s + (span * j) / count, track.length);
      const eye = nearKerb(track, s, j ? b.side : a.side, 4.6);
      eye.copy(road.clearCamera(eye, sampleRoad(track, s).index).eye);
      towers.push({ s, eye });
    }
  }
  return towers;
}

/** All shots are functions of race time, including orbit phase and wheel buzz.
 * No spring or previous-frame state to invalidate after a seek or camera cut. */
export class RaceCamera {
  readonly camera = new PerspectiveCamera(45, 1, 0.1, 3500);
  readonly target = new Vector3();
  readonly forward = new Vector3();
  readonly pivot = new Vector3();
  private readonly up = new Vector3();
  private readonly side = new Vector3();
  private readonly boom = new Vector3();
  private readonly basis = new Matrix4();
  private readonly towers: Tower[];
  private readonly ceiling: number;
  private readonly corridor: number;
  private fov = 60;
  private roll = 0;
  lens: Lens = 'chase';
  shot: number | null = null;

  readonly log = new CameraLog();
  readonly orbit = new FreeOrbitController();
  clearance: 'clear' | 'inside' | 'exempt' = 'clear';
  cutId = '';
  get shotCode() {
    return this.shot === null ? null : shotCodes[this.shot];
  }

  constructor(
    private track: Track,
    readonly road = roadFor(track),
  ) {
    this.towers = towerSets.get(road) ?? broadcastTowers(track, road);
    towerSets.set(road, this.towers);
    this.corridor = road.street ? 2.2 : 9;
    this.ceiling = road.ceiling;
  }

  /** Convert a normalized screen hit to each car's local frame. Exclude a
   * box containing the eye so a T-cam can pick the next car down the road. */
  pick(cars: readonly CarState[], x: number, y: number) {
    const raycaster = new Raycaster();
    raycaster.setFromCamera(new Vector2(x, y), this.camera);
    const bounds = new Box3(new Vector3(-1.04, -0.04, -2.87), new Vector3(1.04, 1.23, 2.69));
    const matrix = new Matrix4(),
      position = new Vector3(),
      ray = raycaster.ray.clone();
    let best = Infinity,
      id: string | undefined;
    for (const car of cars) {
      ray.copy(raycaster.ray).applyMatrix4(getCarMatrix(car, matrix).invert());
      if (bounds.containsPoint(ray.origin) || !ray.intersectBox(bounds, position)) continue;
      const distance = position.distanceToSquared(ray.origin);
      if (distance < best) {
        best = distance;
        id = car.driver.id;
      }
    }
    return id;
  }

  private mount(out: Vector3, x: number, y: number, ahead: number) {
    out
      .copy(this.pivot)
      .addScaledVector(this.side, x)
      .addScaledVector(this.up, y)
      .addScaledVector(this.forward, ahead);
  }

  private readonly candidates: (Tower | undefined)[] = new Array(4);
  private readonly distances = new Float64Array(4);

  private tower(car: CarState) {
    // Keep the nearest two options on each side without sorting all towers
    // or allocating candidate arrays on each trackside frame.
    const { candidates, distances } = this;
    candidates.fill(undefined);
    distances.fill(Infinity);
    for (const tower of this.towers) {
      const lead = wrap(tower.s - car.s, this.track.length),
        trail = this.track.length - lead;
      const forward = lead >= 28 && lead <= 230;
      if (!forward && (trail < 22 || trail > 170)) continue;
      const slot = forward ? 0 : 2,
        distance = forward ? lead : trail;
      if (distance < distances[slot]) {
        candidates[slot + 1] = candidates[slot];
        distances[slot + 1] = distances[slot];
        candidates[slot] = tower;
        distances[slot] = distance;
      } else if (distance < distances[slot + 1]) {
        candidates[slot + 1] = tower;
        distances[slot + 1] = distance;
      }
    }
    this.boom.set(car.x, car.y + 0.6, car.z);
    for (const t of candidates) if (t && this.road.sightLineClear(t.eye, this.boom, this.corridor)) return t;
  }
  private straight(car: Pose) {
    return car.straight ?? sustainedStraight(this.track, sampleRoad(this.track, car.s).index);
  }
  private towerId = -1;
  private lastTower = -1;
  private lastHero = '';
  private lastLens?: Lens;
  private lastShot: number | null = null;

  private trackside(car: CarState, low = false) {
    this.lens = 'trackside';
    this.roll = 0;
    const tower = low ? null : this.tower(car);
    const eye = this.camera.position;
    if (tower) {
      eye.copy(tower.eye);
      this.towerId = tower.s;
      const speed = (car.speedKPH ?? 0) / 3.6;
      this.target
        .copy(this.pivot)
        .addScaledVector(this.forward, Math.min(3.2, speed * 0.035))
        .addScaledVector(vertical, 0.62);
      const distance = Math.max(6, eye.distanceTo(this.pivot));
      const along = Math.abs(this.boom.subVectors(this.pivot, eye).normalize().dot(this.forward));
      this.fov = clamp(
        radToDeg(2 * Math.atan((3.4 + 2.2 * (1 - along)) / distance)),
        8,
        this.straight(car) ? 25 : 36,
      );
      return;
    }
    eye.copy(this.road.kerbCamera(car));
    eye.y = Math.max(eye.y, car.y + 0.35);
    this.target.copy(this.pivot).addScaledVector(vertical, 0.45);
    this.fov = clamp(radToDeg(2 * Math.atan(3 / Math.max(2, eye.distanceTo(this.pivot)))), 24, 60);
  }

  private aerial(angle: number, ceiling: number, span: number) {
    this.lens = 'aerial';
    this.roll = 0;
    const h = Math.max(this.shot === null ? 90 : 80, ceiling + 18 - this.pivot.y);
    this.camera.position.set(Math.cos(angle) * h * 0.95, h, Math.sin(angle) * h * 0.95).add(this.pivot);
    this.mount(this.target, 0, this.shot === null ? 0 : 0.4, this.shot === null ? 4 : 3);
    this.fov = clamp(
      radToDeg(2 * Math.atan(span / this.camera.position.distanceTo(this.pivot))),
      this.shot === null ? 4.5 : 4,
      this.shot === null ? 40 : 30,
    );
  }

  private edit(car: CarState, time: number, film?: Film) {
    const cut = shotAt(time, film?.start ?? filmStart(this.track.id));
    if (!cut || (film && film.hero !== car.driver.id) || car.inPit) return false;
    this.shot = cut.index;
    const { index, elapsed, drift } = cut;
    const eye = this.camera.position;
    const speed = (car.speedKPH ?? 0) / 3.6;
    this.lens = 'chase';
    switch (index) {
      case 0:
        this.mount(eye, -1.43 + 0.84 * drift, 0.61 + 0.51 * drift, -3.86 - 1.52 * drift);
        this.mount(this.target, 0.25 + 0.3 * drift, 0.52, 0.05 + 1.8 * drift);
        this.fov = 66 - 6 * drift;
        this.roll += degToRad(-2.1 + 2.2 * drift);
        break;
      case 1:
      case 5: {
        if (!film) {
          this.trackside(car, index === 1);
          break;
        }
        this.lens = 'trackside';
        this.roll = 0;
        eye.fromArray(index === 1 ? film.firstEye : film.secondEye);
        const range = Math.max(2, eye.distanceTo(this.pivot));
        this.mount(this.target, 0, index === 1 && film.broadcast ? 0.4 : 0.58, 0.9);
        if (film.broadcast) {
          this.fov =
            index === 1
              ? clamp(radToDeg(2 * Math.atan(3.2 / range)), 26, 58)
              : clamp(radToDeg(2 * Math.atan(3.4 / range)), 8, this.straight(car) ? 25 : 32);
        } else {
          this.fov = index === 1 ? 30 + 19 * drift : film.longLens + 2 * drift;
        }
        break;
      }
      case 2: {
        this.lens = 'onboard';
        const buzz = ((0.0025 * Math.sin(90 * elapsed) + 0.0018 * Math.sin(42 * elapsed)) * speed) / 86;
        const legacy = film?.broadcast === false;
        this.mount(eye, 0, (legacy ? 1.2 : 1.13) + buzz, legacy ? 0.105 : 0.27);
        this.mount(this.target, 0.06 * Math.sin(1.65 * elapsed), (legacy ? 0.3 : 0.26) + 3 * buzz, 12);
        this.fov = (legacy ? 92 : 82) + clamp((speed - 70) / 10, 0, 2);
        this.roll -= degToRad(0.38 * (car.yawRate ?? 0));
        break;
      }
      case 3:
        this.mount(eye, -1.26 + 0.75 * drift, 0.42 + 0.28 * drift, 4.46 + 0.78 * drift);
        this.mount(this.target, -0.31, 0.52 - 0.11 * drift, 0.95);
        this.fov = 60 - 3 * drift;
        this.roll += degToRad(1.1 - 0.96 * drift);
        break;
      case 4:
        this.mount(eye, 1.68 - 1.3 * drift, 0.59 + 0.41 * drift, -4.38 - 0.83 * drift);
        this.mount(this.target, -0.1, 0.63, 1.6);
        this.fov = 66 - 5 * drift;
        this.roll += degToRad(1.04 - 0.82 * drift);
        break;
      case 6:
        if (film?.broadcast === false) {
          this.mount(eye, 0.52 - 1.45 * drift, 1.5 + 1.24 * drift, -5.65 - 1.54 * drift);
          this.mount(this.target, 0.12, 0.45, 2.1);
          this.fov = 64 - 9 * drift;
          this.roll += degToRad(clamp(-1.7 * (car.yawRate ?? 0), -1.6, 1.6));
        } else {
          this.aerial(
            (film?.orbit ?? 0.7) + 0.11 * (elapsed - 21.2),
            film?.ceiling ?? this.ceiling,
            22 - 6 * drift,
          );
        }
        break;
      default:
        this.mount(eye, -1.11, 0.92, -1.23);
        this.mount(this.target, -1.58, 0.65, 7.85);
        this.fov = 90 - 2 * drift;
        this.roll += degToRad(clamp(-0.57 * (car.yawRate ?? 0), -0.62, 0.62));
    }
    return true;
  }

  update(car: Pose, mode: Camera, time: number, playing: boolean, reduced: boolean, film?: Film) {
    const { camera, forward, side, up, pivot } = this;
    const eye = camera.position;
    getCarMatrix(car, this.basis);
    pivot.setFromMatrixPosition(this.basis);
    forward.setFromMatrixColumn(this.basis, 2).negate();
    const cut = mode === 'film' && !reduced && film?.hero === car.driver.id ? shotAt(time, film.start) : null;
    const pilot = cut && film?.broadcast === false;
    const onboard = mode === 'onboard' || cut?.index === 2;
    const moving = mode === 'chase' || mode === 'rearQuarter' || mode === 'film';
    const axis = car.cameraMotion;
    if (
      !reduced &&
      axis &&
      (mode === 'chase' || mode === 'rearQuarter' || cut?.index === 6) &&
      this.boom.set(axis[0], axis[1], axis[2]).dot(forward) > 0.85
    )
      forward.copy(this.boom).normalize();
    const bank = onboard ? car.roll : (car.bank ?? car.roll);
    const weight = reduced || pilot ? 0 : mountWeight(bank);
    if (moving && !onboard) pivot.y -= (car.bankLift ?? 0) * (1 - weight);
    const lean = onboard ? bank : weight * bank;
    side.crossVectors(forward, vertical).normalize();
    up.crossVectors(side, forward);
    side.multiplyScalar(Math.cos(lean)).addScaledVector(up, Math.sin(lean));
    up.crossVectors(side, forward).normalize();
    this.shot = null;
    this.towerId = -1;
    this.roll = reduced || pilot || mode === 'orbit' ? 0 : degToRad(cameraRoll(bank));
    if (mode === 'orbit') {
      this.lens = 'orbit';
      this.fov = 56;
      this.orbit.place(car.driver.id, pivot, eye, this.target, this.road);
    } else if (car.onCircuit === false || !car.visible) {
      // Native replay keeps the location of a retired or delayed car in
      // context, without pointing a tight onboard lens at an empty track.
      this.lens = 'aerial';
      this.target.copy(pivot);
      eye.set(17, 86, 36).add(pivot);
      this.fov = 61;
      this.roll = 0;
    } else if (!(mode === 'film' && !reduced && this.edit(car, time, film))) {
      const speed = (car.speedKPH ?? 0) / 3.6;
      const rush = reduced ? 0 : Math.min(1, speed / 90);
      const lag = reduced
        ? 0
        : 0.225 * Math.tanh(0.96 * (axis?.[3] ?? car.yawRate ?? (-Math.tan(car.steering) * speed) / 3.405));
      const dive = reduced ? 0 : (car.chassisLoad ?? chassisLoad(car))[0];
      const station = car.station ?? sampleRoad(this.track, car.s).index;
      const anticipation = reduced
        ? 0
        : clamp(this.road.bend[(station + 10) % this.track.points.length] * 26, -0.95, 0.95) *
          Math.min(1, speed / 45);
      if (mode === 'aerial') {
        this.aerial(0.7 + (reduced ? 0 : (time % 3600) * 0.06), this.ceiling, 26);
      } else if (mode === 'trackside') {
        this.trackside(car);
      } else if (mode === 'onboard') {
        this.lens = 'onboard';
        const wheel = car.distance / wheelRadius;
        const kerb = car.kerb ?? Math.abs(car.lateral ?? 0) > sampleRoad(this.track, car.s).halfWidth - 1.12;
        const buzz =
          !reduced && playing && speed > 8
            ? Math.sin(wheel * 3.7) * 0.0038 * rush ** 2 +
              (kerb ? Math.sin(wheel * 9.5) * 0.0135 * Math.min(1, speed / 35) : 0)
            : 0;
        this.mount(eye, 0, 1.13 + buzz, 0.27);
        this.mount(this.target, 0, -0.07 + buzz * 3.2, 12);
        this.fov = 82 + 4 * rush ** 2;
      } else if (mode === 'rearQuarter') {
        this.lens = 'rearQuarter';
        this.mount(eye, 1.62 + lag * 1.7, 0.99, -4.05 + 0.18 * dive);
        this.mount(this.target, 0.19 + anticipation * 0.25, 0.4, -1.25);
        this.fov = 75 + 5 * rush ** 2;
      } else {
        this.lens = 'chase';
        this.boom.copy(forward).multiplyScalar(Math.cos(lag)).addScaledVector(side, -Math.sin(lag));
        eye
          .copy(pivot)
          .addScaledVector(this.boom, -7.75 + 0.36 * dive)
          .addScaledVector(up, 2.55 - dive * 0.075);
        this.target
          .copy(pivot)
          .addScaledVector(this.boom, 5.65)
          .addScaledVector(side, lag * 2.4 + anticipation)
          .addScaledVector(up, -0.34);
        this.fov = 60.5 + 6.5 * rush ** 2;
      }
    }

    const station = car.station ?? sampleRoad(this.track, car.s).index;
    if (
      this.lastHero !== car.driver.id ||
      this.lastTower !== this.towerId ||
      this.lastLens !== this.lens ||
      this.lastShot !== this.shot
    ) {
      this.lastHero = car.driver.id;
      this.lastTower = this.towerId;
      this.lastLens = this.lens;
      this.lastShot = this.shot;
      this.cutId = [car.driver.id, this.lens, this.shotCode, this.shot, this.towerId].join('/');
    }
    const exempt = this.shot !== null && film?.broadcast === false;
    let inside = false;
    let issue;
    if (!exempt && this.lens !== 'orbit') {
      if (this.lens === 'onboard') {
        issue = this.road.cameraIssue(eye, station)?.issue;
        inside = !!issue;
      } else {
        const cleared = this.road.clearCamera(eye, station);
        eye.copy(cleared.eye);
        issue = cleared.issue;
        inside = cleared.inside;
      }
    }
    this.clearance = exempt ? 'exempt' : inside ? 'inside' : 'clear';
    this.log.record(this.track.id, this.cutId, station, eye, issue, inside, exempt);
    camera.up.copy(vertical);
    camera.lookAt(this.target);
    if (this.roll) camera.rotateZ(-this.roll);
    // Native FOV is horizontal. Preserve extra sky/road in portrait instead of
    // zooming into the airbox, while keeping the lens usable on ultra-wide screens.
    camera.fov = radToDeg(2 * Math.atan(Math.tan(degToRad(this.fov) / 2) / clamp(camera.aspect, 0.78, 2.05)));
    camera.near = this.lens === 'onboard' ? 0.07 : this.lens === 'aerial' ? 0.8 : 0.14;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
  }
}
