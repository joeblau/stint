import {
  ACESFilmicToneMapping,
  Group,
  MathUtils,
  PCFShadowMap,
  Scene,
  SRGBColorSpace,
  type WebGPURenderer,
} from 'three/webgpu';
import { AdaptiveResolution, isDetailed, type Quality } from '../core';
import type { RaceViewportHost } from '../race-host';
import { MiamiMotion } from './motion';
import { publishListener } from './edits';
import type {
  Camera,
  CarState,
  Film,
  Circuit,
  Lighting,
  RaceFrame,
  Replay,
  Track,
  WeatherOverride,
} from '@stint/replay-core/types';
import { isStartingRed, type WeatherSample } from '@stint/replay-core/events';
import type { CarFleet } from '../cars';
import { loadTerrain, type Terrain } from '../terrain';
import { isSheltered, RaceCamera } from './camera';
import { RoadContact } from './contact';
import { Atmosphere } from './atmosphere';
import { TrackLights } from './lights';
import { RaceEffects } from './particles';
import { BroadcastLens } from './lens';

type Resources = Awaited<ReturnType<RaceViewportHost['open']>>;
type CachedTerrain = {
  detail: boolean;
  layer: Terrain;
  contact: RoadContact;
  dispose(): void;
};

export interface VenueOptions {
  circuit: Circuit;
  track: Track;
  replay: Replay;
  quality: Quality;
  photorealReplay: boolean;
  invalidate(): void;
}

export interface VenueFrame {
  selectedDriverId: string;
  camera: Camera;
  playing: boolean;
  controlsVisible: boolean;
  reducedMotion: boolean;
  lighting: Lighting;
  daylight: number;
  weather: WeatherSample | null;
  weatherOverride: WeatherOverride;
}

/** The display loop belongs to the React component. This class only consumes
 * immutable snapshots, so changing lenses never restarts or advances a replay. */
export class VenueRenderer {
  readonly ready: Promise<void>;
  readonly renderer: WebGPURenderer;
  private readonly abort = new AbortController();
  private readonly scene = new Scene();
  private readonly fleet: CarFleet;
  readonly view: RaceCamera;
  private readonly motion: MiamiMotion;
  private readonly resolution: AdaptiveResolution;
  private readonly sky: Atmosphere;
  private readonly lamps: TrackLights;
  private readonly effects: RaceEffects;
  private readonly lens: BroadcastLens;
  private readonly detailed: boolean;
  private terrain?: Terrain;
  private contact?: RoadContact;
  private readonly lastCars: CarState[] = [];
  private readonly carSkyVisibility = (car: CarState) => {
    if (!isSheltered(this.options.track, car)) return 1;
    // The height field samples the roof from above. Cap its visibility at the
    // approximate open solid angle of the enclosed lane or open-sided gallery.
    return Math.min(this.terrain?.bake?.visibilityAt(car.x, car.z) ?? 1, car.inPit ? .015 : .06);
  };
  private sampled?: RaceFrame;
  private sampledRevision?: string;
  private sampledFilm?: Film;
  private sampledReduced = false;
  private width = 1;
  private height = 1;
  private density = 1;
  private cached?: CachedTerrain;
  private readonly stream = new AbortController();
  private readonly fleetDetail: Promise<void>;
  private presented?: () => void;
  private presentationFrame?: number;
  get carCount() {
    return this.lastCars.length;
  }

  constructor(
    private resources: Resources,
    private options: VenueOptions,
  ) {
    const { core, fleet, cache } = resources;
    const { circuit, track, replay, quality, photorealReplay, invalidate } = options;
    this.renderer = core.renderer;
    const renderer = this.renderer;
    this.fleet = fleet;
    this.detailed = isDetailed(core.capabilities, quality, photorealReplay);
    this.resolution = new AdaptiveResolution(quality, this.detailed && photorealReplay, this.detailed);
    this.configureRenderer();
    this.view = new RaceCamera(track);
    this.motion = new MiamiMotion(track, replay, this.view.road);
    this.sky = new Atmosphere(this.scene, renderer, circuit, track, this.detailed, replay.startDate);
    this.lamps = new TrackLights(track, renderer, this.detailed);
    this.effects = new RaceEffects(this.sky.noise, renderer, track);
    this.lens = new BroadcastLens(this.detailed ? (photorealReplay ? 'high' : quality) : 'low', this.sky.key);
    this.scene.add(fleet.group, this.lamps.group, this.effects.group);
    const { signal } = this.abort;
    const firstFrame = new Promise<void>((resolve) => { this.presented = resolve; });
    this.fleetDetail = firstFrame.then(() => {
      if (!signal.aborted) return fleet.loadVenueDetail();
    });
    const key = 'venue/' + track.id;
    // Reuse only a fully streamed set. An interrupted cold load still belongs
    // to its original view and is cancelled immediately when switching away.
    const previous = cache.get(key) as CachedTerrain | undefined;
    if (previous && previous.detail !== this.detailed) {
      previous.dispose();
      cache.delete(key);
    }
    const cached = (this.cached = cache.get(key) as CachedTerrain | undefined);
    const terrain = cached
      ? Promise.resolve(cached.layer)
      : loadTerrain(track, {
          renderer,
          firstFrame,
          camera: this.view.camera,
          quality: this.detailed ? 'high' : 'low',
          signal: this.stream.signal,
          onChange: invalidate,
        });
    this.ready = Promise.all([terrain, fleet.ready]).then(([layer]) => {
      signal.throwIfAborted();
      this.terrain = layer;
      this.contact = cached?.contact ?? new RoadContact(layer.group);
      this.scene.add(layer.group);
      if (!fleet.group.children.some((node) => node instanceof Group)) throw Error('Car models could not load.');
      layer.ready.then(
        () => {
          if (signal.aborted) return;
          this.sky.setTerrain(layer.group);
          this.lens.resetHistory();
          if (!cached) {
            this.cached = { layer, contact: this.contact!, detail: this.detailed, dispose: () => layer.dispose() };
            cache.set(key, this.cached);
          }
          invalidate();
        },
        (error) => {
          if (!signal.aborted) console.warn('Optional venue detail unavailable', error);
        },
      );
    });
  }

  get detailsReady() {
    return this.ready.then(async () => {
      await Promise.all([this.terrain?.ready, this.fleetDetail]);
    });
  }

  private releaseDetails() {
    this.presentationFrame = undefined;
    this.presented?.();
    this.presented = undefined;
  }

  private configureRenderer() {
    const { renderer } = this;
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = this.detailed;
    renderer.shadowMap.type = PCFShadowMap;
  }

  get needsRestore() {
    // The world stage resets tone mapping when transferring the shared
    // canvas back from the globe. Restore sizing and shadows before drawing.
    return this.renderer.toneMapping !== ACESFilmicToneMapping;
  }

  resize(width: number, height: number, density: number) {
    this.configureRenderer();
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.density = density;
    this.view.camera.aspect = this.width / this.height;
    const size = this.resolution.size(this.width, this.height, density);
    this.resources.core.stats.scale = this.resolution.scale;
    this.renderer.setSize(size.width, size.height, false);
  }

  async prepare(frame: RaceFrame, settings: VenueFrame) {
    if (this.stage(frame, settings)) await this.lens.prepare(this.renderer, this.scene, this.view);
  }

  private stage(frame: RaceFrame, settings: VenueFrame) {
    if (!this.terrain || !this.contact || this.abort.signal.aborted) return;
    const { camera, playing, reducedMotion, selectedDriverId, lighting, daylight, weather, weatherOverride } =
      settings;
    const { track, replay } = this.options;
    const { time } = frame;
    const { renderer, view } = this;
    const film = camera === 'film' && !reducedMotion ? replay.film : undefined;
    const activeFilm = film?.hero === selectedDriverId && time >= film.start && time < film.start + 30;
    // An immutable frame can be redrawn many times while paused (orbit,
    // camera changes, progressive textures). Only re-solve when poses change.
    const cars = this.lastCars,
      edit = activeFilm ? film : undefined;
    if (
      frame !== this.sampled ||
      replay.revision !== this.sampledRevision ||
      edit !== this.sampledFilm ||
      reducedMotion !== this.sampledReduced
    ) {
      cars.length = 0;
      for (const car of this.motion.evaluate(frame, reducedMotion)) {
        if (!car.onCircuit || !car.visible || car.opacity <= 0 || edit?.omitted.includes(car.driver.id)) continue;
        cars.push(this.contact.fit(car, reducedMotion));
      }
      this.sampled = frame;
      this.sampledRevision = replay.revision;
      this.sampledFilm = edit;
      this.sampledReduced = reducedMotion;
    }
    const selected = cars.find((c) => c.driver.id === selectedDriverId);
    const hero = selected ?? frame.cars.find((c) => c.driver.id === selectedDriverId) ?? cars[0] ?? frame.cars[0];
    if (!hero) throw Error('No driver positions are available at this time.');
    view.update(hero, selected ? camera : 'aerial', time, playing, reducedMotion, film);
    const night = 1 - daylight,
      wetness = MathUtils.clamp(weather?.rainfall ?? 0, 0, 1);
    const sheltered = isSheltered(track, hero) && view.lens !== 'aerial';
    const height = renderer.domElement.height;
    this.sky.setEnvironment(this.terrain.environment);
    this.sky.update(
      view,
      time,
      lighting,
      daylight,
      weather,
      weatherOverride,
      reducedMotion,
      activeFilm ? film.start + 30 : undefined,
    );
    if (this.terrain.bake) this.terrain.bake.strength.value = this.sky.irradiance;
    this.lamps.update(this.terrain.floodlights, night, view.pivot, height, this.sky.workingScale, this.terrain.tunnelLights);
    this.terrain.update({
      camera: view.camera,
      time,
      night,
      wetness,
      lights: isStartingRed(replay.extras, time) ? 5 : 0,
    });
    this.fleet.update(cars, {
      camera: view.camera,
      skyVisibility: this.carSkyVisibility,
      time,
      reducedMotion,
      controlsVisible: settings.controlsVisible,
      selectedId: hero.driver.id,
      onboard: view.lens === 'onboard',
      quality: this.detailed
        ? this.options.photorealReplay || this.options.quality === 'high'
          ? 'high'
          : 'normal'
        : 'low',
      playing: playing && !reducedMotion,
      night,
      wetness,
    });
    this.effects.update(cars, hero, view, time, wetness, this.sky.wind, night, height, reducedMotion, sheltered);
    return hero;
  }

  render(frame: RaceFrame, settings: VenueFrame, deltaMs: number) {
    if (this.resolution.sample(deltaMs, settings.playing)) this.resize(this.width, this.height, this.density);
    const hero = this.stage(frame, settings);
    if (!hero) return;
    const { renderer, view } = this;
    this.lens.render(
      renderer,
      this.scene,
      view,
      hero,
      settings.playing && !settings.reducedMotion,
      1 - settings.daylight,
      settings.weather?.rainfall ?? 0,
      frame.time,
      this.lastCars,
      deltaMs, this.sky.workingScale,
    );
    // The display loop can pause after one draw. Use the next presentation
    // opportunity independently so a paused replay also finishes streaming.
    if (this.presented && this.presentationFrame === undefined) {
      this.presentationFrame = requestAnimationFrame(() => this.releaseDetails());
    }
    const { position, matrixWorld } = view.camera;
    publishListener({
      x: position.x,
      y: position.y,
      z: position.z,
      rightX: matrixWorld.elements[0],
      rightZ: matrixWorld.elements[2],
      mode: view.lens,
      fixed: view.lens === 'trackside',
      shotCode: view.shotCode,
      spaPilot: view.shot !== null && this.options.replay.film?.broadcast === false,
    });
  }

  pick(x: number, y: number) {
    return this.view.pick(this.lastCars, (2 * x) / this.width - 1, 1 - (2 * y) / this.height);
  }

  dispose() {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    if (this.presentationFrame !== undefined) cancelAnimationFrame(this.presentationFrame);
    publishListener();
    // r188 may still be compiling submissions against this scene during a
    // route change. Keep GPU resources alive until the final submission.
    this.resources.core.renderer.afterCompile(() => {
      if (!this.cached) {
        this.stream.abort();
        this.terrain?.dispose();
      }
      // An unpresented venue must never start streaming details while its
      // draw is still compiling. Release waiters only after aborting the load.
      this.releaseDetails();
      this.terrain = undefined;
      this.sky.dispose();
      this.lamps.dispose();
      this.effects.dispose();
      this.lens.dispose();
      this.scene.clear();
    });
    this.contact = undefined;
    this.lastCars.length = 0;
    this.sampled = undefined;
  }
}
