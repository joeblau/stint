import {
  AmbientLight,
  Color,
  DirectionalLight,
  Group,
  NoToneMapping,
  PerspectiveCamera,
  Scene,
  type WebGPURenderer,
} from 'three/webgpu';
import type { Replay, Track } from '@stint/replay-core/types';
import { acquireViewport } from '../race-host';
import { day, night, verifiedImage, type MapDisplay, type MapCredits } from './atlas';
import { radians } from './camera';
import { aerial, atlasLayer, graticule, mapUniforms, releaseLayers } from './layers';
import { compileAtlas } from './mesh';
import { preloadAtlas } from './preload';
import type { DrawFrame } from './renderer';
import { createCircuitSurface } from './ribbon';
import { tileStream } from './tiles';

const dayBase = new Color(day.base),
  nightBase = new Color(night.base);
const daySun = new Color('#FFF4DB'),
  nightSun = new Color('#ADC8FF');

export function setCamera(camera: PerspectiveCamera, { view, width, height }: MapDisplay) {
  const pitch = view.pitch * radians,
    bearing = view.bearing * radians;
  const rise = Math.sin(pitch),
    high = Math.cos(pitch),
    sin = Math.sin(bearing),
    cos = Math.cos(bearing);
  // Keep this focal length identical to Projection's analytical Jacobian.
  const distance = (height * 1.5) / view.ppm;
  camera.fov = (2 * Math.atan(1 / 3)) / radians;
  camera.aspect = width / height;
  camera.near = Math.max(0.5, distance * 0.015);
  camera.far = Math.max(25000, distance * 6);
  camera.position.set(view.x - sin * distance * rise, distance * high, view.z + cos * distance * rise);
  camera.up.set(sin * high, rise, -cos * high);
  camera.lookAt(view.x, 0, view.z);
  camera.updateProjectionMatrix();
}

/** Shared by the race, the calendar dive and track flyovers. No ownership of the device or car assets. */
export function createBasemap(
  renderer: WebGPURenderer,
  track: Track,
  invalidate: () => void,
  credit?: (data: MapCredits | null) => void,
  availability?: (value: boolean) => void,
) {
  const life = new AbortController();
  const { signal } = life;
  const scene = new Scene(),
    camera = new PerspectiveCamera(),
    base = new Color();
  const lights = new AmbientLight(0xffffff, 1),
    sun = new DirectionalLight(0xffffff, 2);
  sun.position.set(-0.44, 0.39, 0.81);
  const uniforms = mapUniforms(),
    grid = graticule(uniforms);
  const road = createCircuitSurface(track, { invalidate });
  scene.add(lights, sun, grid.mesh, road.scene);
  let buildings: ReturnType<typeof atlasLayer>['buildings'] | undefined;
  let photo: ReturnType<typeof aerial> | undefined;
  let metadata: MapCredits | null | undefined;
  let requested = false,
    unavailable = false,
    lastAvailable: boolean | undefined;
  const footprint = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity };
  for (const { x, z } of track.points) {
    footprint.x0 = Math.min(footprint.x0, x - 1300);
    footprint.x1 = Math.max(footprint.x1, x + 1300);
    footprint.z0 = Math.min(footprint.z0, z - 1300);
    footprint.z1 = Math.max(footprint.z1, z + 1300);
  }
  void preloadAtlas(track).then((result) => {
    if (signal.aborted) return;
    if (result) {
      const layer = atlasLayer(result, uniforms);
      grid.strength.value = 0.17;
      scene.add(layer.group);
      buildings = layer.buildings;
    }
    metadata = result && { sources: result.sources, ortho: result.ortho };
    credit?.(metadata);
    invalidate();
  });
  const tiles = tileStream(track, invalidate, (data, tile) => {
    const group = new Group();
    let bytes = 0;
    if ('close' in data) {
      group.add(aerial(tile, data, 4));
      bytes = Math.ceil((data.width * data.height * 4 * 4) / 3);
    } else {
      const mesh = compileAtlas(data);
      const layer = atlasLayer(mesh, uniforms, -5);
      group.add(layer.group);
      for (const batch of [mesh.land, mesh.strokes, mesh.buildings])
        for (const array of Object.values(batch)) if (ArrayBuffer.isView(array)) bytes += array.byteLength;
    }
    scene.add(group);
    return {
      bytes,
      show(active) {
        group.visible = active;
      },
      dispose() {
        releaseLayers(group);
      },
    };
  });
  function imagery(display: MapDisplay) {
    if (metadata === undefined) return;
    const ortho = metadata?.ortho;
    if (display.satellite && ortho && !requested) {
      requested = true;
      void verifiedImage(track, ortho, signal)
        .then((blob) => createImageBitmap(blob, { imageOrientation: 'flipY' }))
        .then((image) => {
          if (signal.aborted) {
            image.close();
            return;
          }
          photo = aerial(ortho, image, 5);
          scene.add(photo);
          invalidate();
        })
        .catch(() => {
          if (!signal.aborted) {
            unavailable = true;
            invalidate();
          }
        });
    }
    if (photo) photo.visible = display.satellite;
    if (buildings) buildings.visible = !display.satellite;
    const streamed = tiles.update(
      display,
      display.satellite ? (unavailable ? undefined : ortho) : metadata ? footprint : undefined,
    );
    const available = !!(streamed || (ortho && !unavailable));
    if (display.satellite && lastAvailable !== available) {
      lastAvailable = available;
      availability?.(available);
    }
  }
  return {
    camera,
    stop: tiles.stop,
    get ready() {
      return metadata !== undefined && road.ready;
    },
    draw(display: MapDisplay) {
      const { width, height, pixelRatio, daylight } = display;
      setCamera(camera, display);
      // During the globe dive the compositor owns the drawing-buffer size.
      if (!renderer.getRenderTarget()) {
        if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
        if (
          renderer.domElement.width !== Math.floor(width * pixelRatio) ||
          renderer.domElement.height !== Math.floor(height * pixelRatio)
        )
          renderer.setSize(width, height, false);
      }
      uniforms.update(display);
      road.update(display);
      imagery(display);
      // Swift's scene intensities are milliscale relative to Three's PBR radiance.
      lights.intensity = (400 + 450 * daylight) / 500;
      sun.intensity = (900 + 800 * daylight) / 500;
      sun.color.lerpColors(nightSun, daySun, daylight);
      const tone = renderer.toneMapping;
      renderer.toneMapping = NoToneMapping;
      renderer.setClearColor(base.lerpColors(nightBase, dayBase, daylight), 1);
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.toneMapping = tone;
      }
    },
    dispose() {
      life.abort();
      tiles.dispose();
      road.dispose();
      releaseLayers(scene);
    },
  };
}

export async function createWebGPUMap(
  host: HTMLElement,
  track: Track,
  replay: Replay,
  invalidate: () => void,
  lost: (fallback: boolean) => void,
  reducedMotion: boolean,
  signal: AbortSignal,
  credit: (data: MapCredits | null) => void,
  availability: (value: boolean) => void,
) {
  signal.throwIfAborted();
  const lease = acquireViewport(replay, 'map', host, invalidate, lost, reducedMotion);
  signal.addEventListener('abort', lease.release, { once: true });
  try {
    const { core, fleet, low } = await lease.ready;
    signal.throwIfAborted();
    const renderer = core.renderer;
    const map = createBasemap(renderer, track, invalidate, credit, availability);
    const scene = new Scene(),
      sun = new DirectionalLight(0xffffff, 2.4),
      ambient = new AmbientLight(0xffffff, 1.65);
    sun.position.set(-55, 105, -30);
    scene.add(fleet.group, ambient, sun);
    const scales = new Map<string, number>();
    let fleetReady = false;
    void fleet.ready.then(() => {
      fleetReady = true;
      invalidate();
    });
    return {
      current: lease.current,
      backend: core.capabilities.backend,
      stop: map.stop,
      get ready() {
        return fleetReady && map.ready;
      },
      draw({ display, markers, selected, playing, time, labels, controls, reducedMotion }: DrawFrame) {
        if (low) display.pixelRatio = 1;
        map.draw(display);
        const { view, wetness, daylight } = display;
        ambient.intensity = 1.4 + 0.35 * daylight;
        sun.intensity = 1.85 + 0.65 * daylight;
        sun.color.lerpColors(nightSun, daySun, daylight);
        scales.clear();
        for (const m of markers) scales.set(m.car.driver.id, m.scale);
        const close = view.ppm >= 14;
        fleet.update(
          markers.map((m) => m.world),
          {
            selectedId: selected,
            playing,
            time,
            controlsVisible: controls,
            camera: map.camera,
            reducedMotion,
            pixelsPerMeter: view.ppm,
            scale: (car) => scales.get(car.driver.id) ?? 1,
            night: 1 - daylight,
            wetness,
            showTags: close && labels,
            showRing: close,
          },
        );
        // Buildings occlude each other but never obscure the field on a street circuit.
        renderer.autoClear = false;
        try {
          renderer.clearDepth();
          renderer.render(scene, map.camera);
        } finally {
          renderer.autoClear = true;
        }
        return fleet.group.children.some((node) => node instanceof Group);
      },
      dispose() {
        fleet.group.removeFromParent();
        map.dispose();
        scene.clear();
        signal.removeEventListener('abort', lease.release);
        lease.release();
      },
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}
