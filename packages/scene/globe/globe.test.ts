import { expect, test } from 'bun:test';
import { circuits, season } from '@stint/replay-core/catalog';
import { GlobeItinerary, distanceKm, durationLabel, greatCircle, location, unit } from './geodesy';
import { drawRoutes, drawSky, flightCenter, pins, seasonRoutes, sizeCanvas } from './routes';
import { canvasEarth } from './fallback';
import { projectGlobePoint, framing, locationAt, MAX_ZOOM, Orbit } from './view';

const monza = season.find(c => c.id === 'monza')!;
const madrid = season.find(c => c.id === 'madrid')!;
const measure = (label: string) => label.length * 7;

test('calendar legs and flight duration agree with the native globe', () => {
  const routes = seasonRoutes([...circuits].reverse());
  expect(routes).toHaveLength(22);
  expect(routes.every(r => r.from.round > 0 && r.to.round === r.from.round + 1)).toBeTrue();
  const short = greatCircle(season[5], season[6]);
  expect(Math.abs(short.km - 486)).toBeLessThan(30);
  expect(short.seconds).toBe(3);
  const long = greatCircle(season[0], season[1]);
  expect(long.seconds).toBeCloseTo(long.km / 900, 9);
  expect(long.seconds).toBeGreaterThan(8);
  expect(durationLabel(1200)).toBe('1 h 20 min');
  expect(durationLabel(450)).toBe('30 min');
  expect(greatCircle(monza, monza).seconds).toBe(0);
});

test('routes, camera and jet stay on one great circle across the antimeridian and poles', () => {
  for (const [a, b] of [
    [season[0], season[1]], [season[2], season[3]], [season[4], season[5]],
    [{ lat: 0, lon: 179 }, { lat: 0, lon: -179 }],
    [{ lat: 90, lon: 0 }, { lat: -90, lon: 0 }],
  ]) {
    const leg = greatCircle(a, b);
    const orbit = new Orbit(a);
    orbit.fly(a, b, 0);
    expect(orbit.frame(1400, 850, 799).jet).toBeUndefined();
    for (const t of [.01, .1, .25, .5, .8, .99]) {
      const p = location(leg.at(t));
      expect(distanceKm(a, p)).toBeCloseTo(leg.km * t, 6);
      expect(distanceKm(p, b)).toBeCloseTo(leg.km * (1 - t), 6);
      const view = orbit.frame(1400, 850, 800 + leg.seconds * t * 1000);
      expect(view.jet?.progress).toBeCloseTo(t, 9);
      expect(Number.isFinite(view.jet?.heading)).toBeTrue();
      expect(distanceKm(view, p)).toBeLessThan(1e-5);
    }
    const final = orbit.frame(1400, 850, 801 + leg.seconds * 1000);
    expect(final.jet).toBeUndefined();
    expect(orbit.moving).toBeFalse();
    expect(distanceKm(final, b)).toBeLessThan(1e-6);
  }
});

test('redirecting in flight starts exactly at the displayed position and reset cancels it', () => {
  const orbit = new Orbit(monza);
  orbit.fly(monza, madrid, 0);
  const midpoint = orbit.frame(1300, 820, 2300);
  orbit.fly(madrid, season[14], 2300);
  const redirected = orbit.frame(1300, 820, 2300);
  expect(distanceKm(redirected, midpoint)).toBeLessThan(1e-6);
  expect(redirected.zoom).toBe(midpoint.zoom);
  expect(redirected.jet?.progress).toBe(0);
  expect(redirected.jet?.heading).toBe(midpoint.jet!.heading);
  expect(redirected.jet?.pitch).toBe(midpoint.jet!.pitch);
  expect(redirected.jet?.opacity).toBe(midpoint.jet!.opacity);
  expect(redirected.jet?.altitude).toBe(midpoint.jet!.altitude);
  expect(orbit.frame(1300, 820, 2301).jet?.opacity).toBe(1);
  orbit.reset(2450, true);
  expect(orbit.trail).toBeUndefined();
  expect(orbit.moving).toBeFalse();
  expect(orbit.view.zoom).toBe(1);
});

test('rapid zoom button taps accumulate and preserve the intended focus point', () => {
  const orbit = new Orbit(monza);
  orbit.focus(madrid, 1.6, 0, false);
  orbit.frame(1280, 720, 50);
  orbit.zoomBy(1.5, 70, false);
  orbit.frame(1280, 720, 110);
  orbit.zoomBy(1.5, 120, false);
  const view = orbit.frame(1280, 720, 1000);
  expect(view.zoom).toBeCloseTo(3.6, 6);
  expect(distanceKm(view, madrid)).toBeLessThan(1e-6);
  orbit.zoomBy(100, 1150, true);
  expect(orbit.view.zoom).toBeGreaterThan(MAX_ZOOM);
  expect(orbit.moving).toBeFalse();
});

test('pointer projection round-trips all venues and wheel zoom stays anchored', () => {
  for (const c of circuits) {
    const orbit = new Orbit(c);
    const f = orbit.frame(1440, 900, 0);
    const { x, y } = projectGlobePoint(f, unit(c))!;
    expect(distanceKm(locationAt(f, x, y), c)).toBeLessThan(1e-6);
    const anchor = locationAt(f, f.cx + 53, f.cy - 28);
    orbit.zoom(f, f.cx + 53, f.cy - 28, 1.5);
    const zoomed = orbit.frame(1440, 900, 1);
    expect(distanceKm(anchor, locationAt(zoomed, f.cx + 53, f.cy - 28))).toBeLessThan(1e-6);
  }
});

test('selected pin stays accessible and labels clear other pins at compact and desktop sizes', () => {
  for (const [w, h] of [[320, 480], [390, 844], [480, 320], [568, 320], [640, 360], [820, 1180], [1024, 768], [1280, 720], [1440, 900]]) {
    for (const selected of circuits) {
      const frame = new Orbit(selected).frame(w, h, 0);
      const visible = pins(frame, circuits, selected, measure);
      expect(visible[0].races).toEqual([selected]);
      expect(visible[0].label).toBeDefined();
      for (const pin of visible) {
        const label = pin.label;
        if (!label) continue;
        expect(visible.some(other => other.x >= label.x && other.x <= label.x + label.w &&
          other.y >= label.y && other.y <= label.y + label.h)).toBeFalse();
      }
    }
  }
});

test('closely spaced archive races can be selected even at maximum zoom on a phone', () => {
  const pair = circuits.filter(c => c.id === 'imola' || c.id === 'mugello');
  const frame = framing(320, 480, { ...flightCenter(pair), zoom: MAX_ZOOM });
  const grouped = pins(frame, circuits, season[0], measure);
  expect(grouped.some(p => p.races.length > 1)).toBeFalse();
  for (const race of pair) expect(grouped.find(p => p.races[0].id === race.id)).toBeDefined();
});

test('perspective limb, ray intersection and projection match analytic camera at each altitude', () => {
  for (const distance of [40_000_000, 15_000_000, 5_000_000, 2_000_000, 300_000, 10_000]) {
    const f = framing(1440, 900, { lat: 0, lon: 0, zoom: 40_000_000 / distance });
    const r = 1 + distance / 6371000;
    const limb = Math.acos(1 / r);
    for (const angle of [0, .3 * limb, .6 * limb, .999 * limb]) {
      const coord = { lat: 0, lon: angle * 180 / Math.PI };
      const point = projectGlobePoint(f, unit(coord))!;
      const x = f.cx + 450 / Math.tan(Math.PI / 12) * Math.sin(angle) / (r - Math.cos(angle));
      expect(Math.abs(point.x - x)).toBeLessThan(.01);
      expect(distanceKm(locationAt(f, point.x, point.y), coord)).toBeLessThan(1e-5);
    }
    expect(projectGlobePoint(f, unit({ lat: 0, lon: limb * 180 / Math.PI + .01 }))).toBeNull();
  }
});

test('adjacent flights support both calendar directions and a common airborne sample', () => {
  for (const [a, b] of [[0, 5], [5, 0]]) {
    const flight = GlobeItinerary.alongCalendar(season[a], season[b], season);
    expect(flight.legs.length).toBe(5);
    let seconds = 0;
    for (const [i, leg] of flight.legs.entries()) {
      const middle = flight.position(seconds + leg.seconds * .5);
      expect(middle.altitude).toBeCloseTo(1, 9);
      expect(distanceKm(middle.coordinate, location(leg.at(.5)))).toBeLessThan(1e-6);
      seconds += leg.seconds;
      expect(distanceKm(flight.position(seconds).coordinate, season[a + Math.sign(b - a) * (i + 1)])).toBeLessThan(1e-6);
    }
  }
  const arcs = seasonRoutes(circuits);
  expect(arcs.every(r => greatCircle(r.from, r.to).arc / (r.points.length - 1) <= Math.PI / 720)).toBeTrue();
});

test('pins hide at circuit scale and signatures retain all forty memberships', async () => {
  const { pinSignature } = await import('./pins');
  const indices = new Map(circuits.map((c, i) => [c.id, i]));
  expect(pinSignature(circuits, indices, null, false)).toBe((1n << 40n) - 1n);
  expect(pinSignature(circuits, indices, monza, true) >> 63n).toBe(1n);
  const f = framing(1200, 800, { ...monza, zoom: 4000 });
  expect(pins(f, circuits, monza, measure)).toHaveLength(0);
  expect(pins(framing(1200, 800, { ...monza, zoom: 3999 }), circuits, monza, measure)).toHaveLength(1);
});

test('procedural jet retains independent centered thirty-metre normalization', async () => {
  const { normalizeJet, proceduralJet, disposeJet } = await import('./jet');
  const { Box3, Vector3 } = await import('three/webgpu');
  const pivot = normalizeJet(proceduralJet());
  const bounds = new Box3().setFromObject(pivot);
  expect(pivot.children[0].children).toHaveLength(6);
  expect(bounds.getSize(new Vector3()).z).toBeCloseTo(30, 6);
  expect(bounds.getCenter(new Vector3()).length()).toBeLessThan(1e-5);
  disposeJet(pivot);
});

test('the projected nose remains on the live geodesic trail at every flight phase', async () => {
  const { normalizeJet, proceduralJet, poseJet, disposeJet } = await import('./jet');
  const { Mesh, Vector3 } = await import('three/webgpu');
  const pivot = normalizeJet(proceduralJet());
  const nose = new Vector3(0, 0, Infinity);
  pivot.traverse(child => {
    if (!(child instanceof Mesh)) return;
    const vertices = child.geometry.getAttribute('position');
    for (let i = 0; i < vertices.count; i++) {
      const p = child.localToWorld(new Vector3().fromBufferAttribute(vertices, i));
      if (p.z < nose.z) nose.copy(p);
    }
  });
  for (const [a, b] of [[monza, madrid], [season[0], season[1]]]) {
    const orbit = new Orbit(a);
    orbit.fly(a, b, 0);
    for (const t of [.005, .25, .5, .95]) {
      const frame = orbit.frame(1240, 710, 800 + orbit.trail!.seconds * t * 1000);
      poseJet(pivot, frame);
      const p = pivot.localToWorld(nose.clone());
      const k = frame.focal / (frame.cameraRadius - p.z);
      const trail = projectGlobePoint(frame, orbit.trail!.at(orbit.progress))!;
      expect(Math.hypot(frame.cx + k * p.x - trail.x, frame.cy - k * p.y - trail.y)).toBeLessThan(.01);
    }
  }
  disposeJet(pivot);
});

test('clusters use a strict 36px radius, a 300km expansion floor and a spherical center', async () => {
  const { clusterDistance } = await import('./pins');
  const frame = framing(1500, 900, { lat: 0, lon: 0, zoom: 1 });
  const at = (i: number, dx: number) => ({ ...season[i], ...locationAt(frame, frame.cx + dx, frame.cy) });
  expect(pins(frame, [at(0, 0), at(1, 35.99)], null, measure)).toHaveLength(1);
  expect(pins(frame, [at(0, 0), at(1, 36.01)], null, measure)).toHaveLength(2);
  expect(clusterDistance(40_000_000)).toBe(8_800_000);
  expect(clusterDistance(600_000)).toBe(300_000);
  const center = flightCenter([{ ...monza, lon: 179 }, { ...monza, lon: -179 }]);
  expect(Math.abs(center.lon)).toBeCloseTo(180);
});

test('all caption rectangles avoid pins and other captions at every layout size', () => {
  for (const [w, h] of [[320,480],[390,844],[480,320],[568,320],[640,360],[820,1180],[1024,768],[1280,720],[2560,1440]]) {
    const frame = new Orbit(monza).frame(w, h, 0);
    for (const list of [season, circuits]) {
      const groups = pins(frame, list, monza, measure);
      for (const { label } of groups) {
        if (!label) continue;
        const intersects = (x: number, y: number, w: number, h: number) =>
          label.x + label.w > x && label.x < x + w && label.y + label.h > y && label.y < y + h;
        expect(groups.some(pin => intersects(pin.x - 16, pin.y - 16, 32, 32))).toBeFalse();
        expect(groups.some(({ label: l }) => l && l !== label && intersects(l.x, l.y, l.w, l.h))).toBeFalse();
      }
    }
  }
});

function injectGlobal(target: object, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value });
  return () => {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  };
}

test('routes.ts handles HTMLCanvasElement.prototype.getContext("2d") returning null without crashing', () => {
  class FakeCanvasElement {
    width = 0;
    height = 0;
    getContext(_type: string): CanvasRenderingContext2D | null {
      return null;
    }
  }
  const restore = [injectGlobal(globalThis, 'HTMLCanvasElement', FakeCanvasElement)];
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
    if (type === '2d') return null;
    return originalGetContext.call(this, type as never);
  } as typeof HTMLCanvasElement.prototype.getContext;
  try {
    const canvas = new HTMLCanvasElement() as unknown as HTMLCanvasElement;
    const sized = sizeCanvas(canvas, 800, 600);
    expect(sized.ctx).toBeNull();
    expect(sized.changed).toBeTrue();
    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(sizeCanvas(canvas, 800, 600)).toEqual({ ctx: null, changed: false });

    expect(drawSky(canvas, 800, 600)).toBeFalse();

    const orbit = new Orbit(monza);
    orbit.fly(monza, madrid, 0);
    const frame = orbit.frame(800, 600, 1500);
    expect(frame.jet).toBeDefined();
    expect(
      drawRoutes(canvas, frame, seasonRoutes(season), monza, new Set([season[0].id]), orbit.trail, 0.5),
    ).toBeFalse();
  } finally {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    for (const undo of restore.reverse()) undo();
  }
});

test('fallback.ts handles null 2D contexts on primary and offscreen atlas canvases cleanly', () => {
  let createdImages = 0;
  const loadedImages: Array<{ width: number; height: number; crossOrigin: string; src: string; onload: (() => void) | null }> = [];
  class FakeImage {
    width = 16;
    height = 8;
    crossOrigin = '';
    src = '';
    onload: (() => void) | null = null;
    constructor() {
      createdImages++;
      loadedImages.push(this);
    }
  }
  class FakeCanvasElement {
    width = 0;
    height = 0;
    style = { cssText: '' };
    getContext(_type: string): CanvasRenderingContext2D | null {
      return null;
    }
  }
  const restore = [
    injectGlobal(globalThis, 'HTMLCanvasElement', FakeCanvasElement),
    injectGlobal(globalThis, 'Image', FakeImage),
    injectGlobal(globalThis, 'document', { createElement: () => new HTMLCanvasElement() }),
  ];
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
    if (type === '2d') return null;
    return originalGetContext.call(this, type as never);
  } as typeof HTMLCanvasElement.prototype.getContext;
  try {
    const primary = new HTMLCanvasElement() as unknown as HTMLCanvasElement;
    let invalidated = 0;
    const earth = canvasEarth(primary, () => { invalidated++; });
    expect(earth.available).toBeFalse();
    expect(createdImages).toBe(0);
    const frame = new Orbit(monza).frame(800, 600, 0);
    expect(earth.draw(frame, false, false)).toBeFalse();
    earth.dispose();
    expect(invalidated).toBe(0);

    // Primary canvas succeeds, while offscreen atlas canvas getContext("2d") returns null.
    const primaryWithCtx = new HTMLCanvasElement() as unknown as HTMLCanvasElement;
    primaryWithCtx.getContext = ((type: string) =>
      type === '2d'
        ? ({
            createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
          } as unknown as CanvasRenderingContext2D)
        : null) as HTMLCanvasElement['getContext'];
    const partialEarth = canvasEarth(primaryWithCtx, () => { invalidated++; });
    expect(partialEarth.available).toBeTrue();
    expect(createdImages).toBe(3);
    for (const img of loadedImages) img.onload?.();
    expect(invalidated).toBe(0);
    expect(partialEarth.draw(frame, false, false)).toBeFalse();
    partialEarth.dispose();
    expect(loadedImages.every(img => img.onload === null)).toBeTrue();
  } finally {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    for (const undo of restore.reverse()) undo();
  }
});
