import { Frustum, Group, Matrix4, Sphere, type Camera, type WebGPURenderer } from 'three/webgpu';
import { grid } from '@stint/replay-core/catalog';
import { modelAliases, normalizeTeam } from '@stint/replay-core/grid';
import type { CarState, Driver, Replay } from '@stint/replay-core/types';
import { atlasColumns, atlasRows } from './assets';
import { CarBatches, shadows, type Batch } from './batches';
import { disposeModel, loadCockpit, loadParts, release, streamTyres } from './loader';
import { Articulation, getCarMatrix } from './pose';
import { FleetOverlays } from './overlays';
import { prefersReducedMotion } from '../core/clock';

export { getCarMatrix, wheelRadius } from './pose';
export { assetURLs } from './assets';

export interface FleetOptions {
  mode: 'map' | 'venue';
  drivers: readonly Driver[];
  replay?: Replay;
  renderer?: WebGPURenderer;
  afterCompile?: (release: () => void) => void;
  onChange?: () => void;
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
}

export interface FleetView {
  camera?: Camera;
  time?: number;
  reducedMotion?: boolean;
  controlsVisible?: boolean | number;
  showTags?: boolean;
  showRing?: boolean;
  selectedId?: string;
  onboard?: boolean;
  playing?: boolean;
  scale?: number | ((car: CarState) => number);
  skyVisibility?: (car: CarState) => number;
  pixelsPerMeter?: number;
  quality?: 'low' | 'normal' | 'high';
  night?: number;
  wetness?: number;
}

type Visible = { car: CarState; distance: number };
const nearest = (a: Visible, b: Visible) => a.distance - b.distance;

export function mapDetail(pixelsPerMeter: number, previous: boolean) {
  return pixelsPerMeter >= (previous ? 14 : 17);
}

/** Team substitutes have first claim on vacant team slots. Keep 22 and 23 for larger grids. */
export function liverySlots(drivers: readonly Driver[]) {
  const aliases = modelAliases(drivers);
  const slots = new Map<string, number>();
  const free = new Set(Array.from({ length: atlasColumns * atlasRows }, (_, i) => i));
  const waiting: Driver[] = [];
  for (const driver of drivers) {
    const id = aliases[driver.id] ?? driver.id;
    const paint = grid.findIndex((d) => d.id === id);
    const known = grid.some((d) => normalizeTeam(d.team) === normalizeTeam(driver.team));
    if (free.has(paint) && (!known || normalizeTeam(driver.team) === normalizeTeam(grid[paint].team))) {
      slots.set(driver.id, paint);
      free.delete(paint);
    } else waiting.push(driver);
  }
  for (const driver of waiting.sort((a, b) => a.id.localeCompare(b.id))) {
    const slot = free.values().next().value ?? 0;
    slots.set(driver.id, slot);
    free.delete(slot);
  }
  return slots;
}

/**
 * Reusable by the map and the full venue. Owns its GPU resources, not the renderer,
 * camera, race clock or animation loop. Initial map loads never fetch the cockpit.
 */
export class CarFleet {
  readonly group = new Group();
  readonly ready: Promise<void>;
  private readonly controller = new AbortController();
  private readonly slots: Map<string, number>;
  private readonly limit: number;
  private venue: boolean;
  private closeMap = false;
  private readonly articulation = new Map<string, Articulation>();
  private readonly overlays: FleetOverlays;
  private readonly drawList: Visible[] = [];
  private readonly records: Visible[] = [];
  private readonly before = new Map<string, CarState>();
  private readonly after = new Map<string, CarState>();
  private sampleTime = NaN;
  private sampling?: CarState;
  private frameTime = 0;

  private sampleWindow(offset: number, target: Map<string, CarState>) {
    const replay = this.options.replay!;
    const frame = replay.sample(Math.max(0, Math.min(replay.duration, this.frameTime + offset)));
    target.clear();
    if (frame) for (const car of frame.cars) target.set(car.driver.id, car);
  }

  // Share one symmetric pair of replay samples across all 22 cars, including paused redraws.
  private readonly steeringSample = (t: number) => {
    if (this.sampleTime !== this.frameTime) {
      this.sampleWindow(-0.18, this.before);
      this.sampleWindow(0.18, this.after);
      this.sampleTime = this.frameTime;
    }
    const car = this.sampling!;
    return (t < this.frameTime ? this.before : this.after).get(car.driver.id) ?? car;
  };
  private readonly shadow: Batch;
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();
  private readonly bounds = new Sphere();
  private overview?: CarBatches;
  private detail?: CarBatches;
  private cockpit?: Group;
  private loadingDetail?: Promise<void>;
  private loadingTyres?: Promise<void>;
  private loadingCockpit?: Promise<void>;
  private lastCars?: readonly CarState[];
  private lastView?: FleetView;

  constructor(private readonly options: FleetOptions) {
    this.slots = liverySlots(options.drivers);
    this.limit = Math.max(grid.length, options.drivers.length);
    this.venue = options.mode === 'venue';
    this.group.name = 'Stint fleet';
    this.shadow = shadows(this.group, this.limit);
    this.overlays = new FleetOverlays(this.group, options.drivers, this.slots);
    for (const driver of options.drivers) this.articulation.set(driver.id, new Articulation());
    if (options.signal?.aborted) this.dispose();
    else options.signal?.addEventListener('abort', this.dispose, { once: true });
    this.ready = this.controller.signal.aborted ? Promise.resolve() : this.prepare();
  }

  setMode(mode: FleetOptions['mode']) {
    if (this.controller.signal.aborted || this.venue === (mode === 'venue')) return;
    this.venue = mode === 'venue';
    this.overview?.setMode(this.venue);
    this.detail?.setMode(this.venue);
    this.lastCars = this.lastView = undefined;
  }

  private async prepare() {
    await this.load(false);
    // Keep the fleet drawable even if the overview could not be constructed.
    if (!this.overview && !this.controller.signal.aborted) await this.ensureDetail();
  }

  /** Start after the first venue frame. Close map zoom may have already loaded
   * these batches, which remain in use across camera and mode changes. */
  async loadVenueDetail() {
    if (this.controller.signal.aborted || !this.venue) return;
    await this.ensureDetail();
    if (this.controller.signal.aborted || !this.venue || !this.detail) return;
    await Promise.all([this.ensureTyres(this.detail), this.loadingCockpit]);
  }

  private async load(detail: boolean) {
    const { signal } = this.controller;
    try {
      const parts = await loadParts(detail, signal, this.options.renderer, {
        drivers: this.options.drivers,
        slots: this.slots,
      });
      const batches = new CarBatches(parts, this.limit, this.venue, detail);
      if (signal.aborted) {
        disposeModel(batches.group);
        return;
      }
      if (detail) {
        this.detail = batches;
        const previous = batches.body.onAfterRender;
        batches.body.onAfterRender = () => {
          // compileAsync traverses onAfterRender too, but only actual draws enter info.beginRender.
          if (!this.options.renderer?.info.currentCall) return;
          batches.body.onAfterRender = previous;
          void this.ensureTyres(batches);
        };
      } else this.overview = batches;
      this.group.add(batches.group);
      this.refresh();
    } catch (error) {
      this.report(error);
    }
  }

  private ensureDetail() {
    return (this.loadingDetail ??= this.load(true));
  }

  private ensureTyres(batches: CarBatches) {
    const { signal } = this.controller;
    return (this.loadingTyres ??= streamTyres(signal, this.options.renderer)
      .then((maps) => {
        if (!maps) return;
        if (signal.aborted) {
          if (maps.orm) release(maps.orm);
          if (maps.normal) release(maps.normal);
          return;
        }
        batches.upgradeTyres(maps.orm, maps.normal);
        this.options.onChange?.();
      })
      .catch((error) => this.report(error)));
  }

  private async ensureCockpit() {
    try {
      const cockpit = await loadCockpit(this.controller.signal, this.options.renderer);
      if (this.controller.signal.aborted) {
        disposeModel(cockpit);
        return;
      }
      this.cockpit = cockpit;
      this.group.add(cockpit);
      this.refresh();
    } catch (error) {
      this.report(error);
    }
  }

  private report(error: unknown) {
    if (this.controller.signal.aborted) return;
    if (this.options.onError) this.options.onError(error);
    else console.warn('Car detail unavailable', error);
  }

  private refresh() {
    // A paused race must immediately show newly loaded bodywork.
    if (this.lastCars) this.update(this.lastCars, this.lastView);
    this.options.onChange?.();
  }

  update(cars: readonly CarState[], view: FleetView = {}) {
    if (this.controller.signal.aborted) return;
    this.lastCars = cars;
    this.lastView = view;
    const { camera, night = 0, wetness = 0, selectedId, playing = true } = view;
    if (view.onboard) this.loadingCockpit ??= this.ensureCockpit();
    const reduced = view.reducedMotion ?? prefersReducedMotion();
    const time = view.time ?? performance.now() / 1000;
    const ppm = view.pixelsPerMeter ?? 0;
    this.closeMap = !this.venue && mapDetail(ppm, this.closeMap);
    if (this.closeMap) void this.ensureDetail();
    if (this.cockpit) this.cockpit.visible = false;
    const distant = this.overview ?? this.detail;
    if (!distant) return;
    const closeRange = view.quality === 'low' ? 9 : view.quality === 'high' ? 42 : 23;
    const limit = view.quality === 'low' ? 1 : view.quality === 'high' ? 7 : 4;
    this.frameTime = time;
    const nearby = this.drawList;
    nearby.length = 0;
    const cull = camera && this.venue;
    if (cull) {
      camera.updateMatrixWorld();
      this.frustum.setFromProjectionMatrix(
        this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        camera.coordinateSystem,
        camera.reversedDepth,
      );
    }
    const fading = this.overlays.begin(
      view.controlsVisible ?? true,
      reduced,
      view.showTags ?? !this.venue,
      view.showRing ?? !this.venue,
    );
    if (fading && (view.showTags || view.showRing || !this.venue)) this.options.onChange?.();
    this.shadow.count = 0;
    this.overview?.begin(night, wetness, this.venue);
    this.detail?.begin(night, wetness, this.venue);
    for (const car of cars) {
      if (!car.visible || car.opacity <= 0 || (this.venue && car.onCircuit === false)) continue;
      const hero = selectedId === car.driver.id;
      const point = this.bounds.center.set(car.x, car.y, car.z);
      this.bounds.radius = 7; // Include shadows just outside the lens.
      if (cull && !hero && !this.frustum.intersectsSphere(this.bounds)) continue;
      const distance2 = cull ? point.distanceToSquared(camera.position) : Infinity;
      const entry = (this.records[nearby.length] ??= { car, distance: distance2 });
      entry.car = car;
      entry.distance = distance2;
      nearby.push(entry);
    }
    if (this.venue) nearby.sort(nearest);
    let fineCount = 0;
    const replay = this.options.replay;
    for (const { car, distance } of nearby) {
      const hero = selectedId === car.driver.id;
      const fine = this.venue ? hero || (distance < closeRange * closeRange && fineCount++ < limit) : this.closeMap;
      const level = (fine ? this.detail : undefined) ?? distant;
      const scale = typeof view.scale === 'function' ? view.scale(car) : (view.scale ?? 1);
      if (scale <= 0) continue;
      const matrix = getCarMatrix(car, this.matrix, scale);
      const slot = this.slots.get(car.driver.id) ?? 0;
      this.sampling = car;
      const sample = replay && view.time != null && fine ? this.steeringSample : undefined;
      const visual = this.articulation.get(car.driver.id)?.update(car, time, playing && !reduced, sample);
      level.place(car, matrix, slot, playing && !reduced, visual, view.skyVisibility?.(car) ?? 1);
      this.overlays.place(car, matrix, slot, hero, scale, ppm, camera);
      if (!this.venue || !this.options.renderer?.shadowMap.enabled) this.shadow.addPart(matrix, car.opacity);
      if (this.cockpit && view.onboard && hero) {
        this.cockpit.visible = true;
        this.cockpit.matrix.copy(matrix);
        this.cockpit.matrixWorldNeedsUpdate = true;
      }
    }
    this.sampling = undefined;
    this.overview?.commit();
    this.detail?.commit();
    this.shadow.commit();
    this.overlays.commit();
  }

  readonly dispose = () => {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.options.signal?.removeEventListener('abort', this.dispose);
    this.group.removeFromParent();
    if (this.options.afterCompile) this.options.afterCompile(() => disposeModel(this.group));
    else disposeModel(this.group);
    this.before.clear();
    this.after.clear();
    this.records.length = this.drawList.length = 0;
    this.overview = this.detail = this.cockpit = this.lastCars = this.lastView = undefined;
  };
}
