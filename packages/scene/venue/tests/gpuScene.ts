import {
  ACESFilmicToneMapping, BoxGeometry, DataTexture, MathUtils, Mesh, MeshStandardNodeMaterial, PCFShadowMap,
  PerspectiveCamera, PlaneGeometry, RenderPipeline, RenderTarget, Scene, Vector3, WebGPURenderer,
  type InstancedBufferAttribute,
} from 'three/webgpu';
import { texture } from 'three/tsl';
import type { Circuit, CarState, Track } from '@stint/replay-core/types';
import type { WeatherSample } from '@stint/replay-core/events';
import { capabilitiesOf } from '../../core/capabilities';
import { Atmosphere } from '../atmosphere';
import type { RaceCamera } from '../camera';
import { BroadcastLens, stintCinemaPrintNode } from '../lens';
import { TrackLights } from '../lights';
import { RaceEffects } from '../particles';

const size = 64;
const clamp = (x: number) => MathUtils.clamp(x, 0, 1);
const grey = (x: number) => Math.round(clamp(x / (size - 1)) * 255) / 255;

/** Independent CPU evaluation of the Metal kernel on a horizontal grey ramp.
 * Symmetric vertically, so texture readback origin does not matter. */
function printReference(x: number, y: number, channel: number) {
  const source = grey(x);
  const rr = ((2 * (x + .5) / size - 1) ** 2 + (2 * (y + .5) / size - 1) ** 2) / 2;
  const taps = [grey(x - 6), grey(x + 6)];
  const light = taps.reduce((sum, t) => sum + 2 * t * MathUtils.smoothstep(t, .64, .99), 0);
  const rgb = [.027, .017, .009].map(k => (source + light * k * (1 - source)) * (1 - .128 * rr ** 2));
  const luma = rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
  const toe = 1 - MathUtils.smoothstep(luma, .035, .47), shoulder = MathUtils.smoothstep(luma, .59, 1);
  const tint = [-.014, .005, .011][channel] * toe + [.012, .004, -.009][channel] * shoulder;
  const c = luma + (rgb[channel] - luma) * (1.065 - .16 * shoulder - .13 * toe);
  const print = (c - .4) * 1.082 + .392 + [.054, .052, .052][channel] * Math.exp(-7 * luma)
    + tint - [.052, .051, .05][channel] * shoulder;
  return Math.round(255 * clamp(print));
}

async function checkPrint(renderer: WebGPURenderer) {
  const pixels = new Uint8Array(size * size * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = i % 4 === 3 ? 255 : grey((i >> 2) % size) * 255;
  const ramp = new DataTexture(pixels, size, size);
  ramp.needsUpdate = true;
  const target = new RenderTarget(size, size);
  renderer.setSize(size, size);
  renderer.setRenderTarget(target);
  const pipeline = new RenderPipeline(renderer, stintCinemaPrintNode(texture(ramp)));
  pipeline.outputColorTransform = false;
  pipeline.render();
  const actual = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size);
  let error = 0;
  for (let i = 0; i < pixels.length; i++) {
    const expected = i % 4 === 3 ? 255 : printReference((i >> 2) % size, Math.floor(i / (4 * size)), i % 4);
    error = Math.max(error, Math.abs(expected - actual[i]));
  }
  renderer.setRenderTarget(null);
  pipeline.dispose();
  target.dispose();
  ramp.dispose();
  if (error > 1) throw Error('CinemaPrint exceeded 1/255. Worst channel delta ' + error);
  return error;
}

async function check() {
  const quality = location.search === '?high' ? 'high' : location.search === '?auto' ? 'auto' : 'low';
  const detailed = quality !== 'low';
  const renderer = new WebGPURenderer({ forceWebGL: !detailed, antialias: true });
  await renderer.init();
  const caps = capabilitiesOf(renderer);
  if (detailed ? !caps.mrt || !caps.compute : caps.backend !== 'webgl2') throw Error('Expected backend unavailable');
  const error = await checkPrint(renderer);
  const target = new RenderTarget(320, 180);
  renderer.setSize(320, 180);
  renderer.setRenderTarget(target);
  renderer.shadowMap.enabled = detailed;
  renderer.shadowMap.type = PCFShadowMap;
  renderer.toneMapping = ACESFilmicToneMapping;
  const scene = new Scene();
  const camera = new PerspectiveCamera(65, 16 / 9, .1, 1000);
  camera.position.set(0, 1.6, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const track = { points: [{ x: 0, y: 0, z: 0 }] } as Track;
  const sky = new Atmosphere(scene, renderer, {} as Circuit, track, detailed);
  const lamps = new TrackLights(track, renderer, detailed);
  const effects = new RaceEffects(sky.noise, renderer, track);
  const lens = new BroadcastLens(quality);
  const car = {
    x: 0, y: 0, z: 0, heading: 0, roll: 0, pitch: 0, speedKPH: 290, distance: 31, s: 0,
    visible: true, opacity: 1, straight: true, driver: { id: 'NOR' },
  } as CarState & { straight: boolean };
  const view = {
    camera, lens: 'chase', pivot: new Vector3(), forward: new Vector3(0, 0, -1), target: new Vector3(),
    cutId: 'chase', shot: null,
  } as RaceCamera;
  const box = new Mesh(new BoxGeometry(), new MeshStandardNodeMaterial({ color: 'red' }));
  box.castShadow = box.receiveShadow = true;
  const plane = new Mesh(new PlaneGeometry(500, 500), new MeshStandardNodeMaterial({ color: 'white' }));
  plane.rotation.x = -Math.PI / 2;
  plane.position.y = -.5;
  plane.receiveShadow = true;
  scene.add(lamps.group, effects.group, box, plane);
  const survey = [{ x: 15, y: 21, z: -7 }, { x: -15, y: 21, z: -8 }];
  const read = async (slot: number, name: string) => {
    const mesh = effects.group.children[slot] as Mesh;
    const attr = mesh.geometry.getAttribute(name) as InstancedBufferAttribute;
    return detailed ? new Float32Array(await renderer.getArrayBufferAsync(attr)) : attr.array;
  };
  const { inspector } = renderer;
  const begin = inspector.beginRender;
  let dofWidth = 0, ssrWidth = 0;
  inspector.beginRender = function (uid, scene, camera, target) {
    if (target?.texture?.name === 'Depth Of Field / Composite') dofWidth = target.width;
    if (target?.texture?.name === 'SSR / Reflections') ssrWidth = target.width;
    begin.call(this, uid, scene, camera, target);
  };
  for (const [i, time] of [0, .1, .2, .3, 0].entries()) {
    const wet = i === 0 || i === 4 ? 0 : 1;
    const night = i === 2 || i === 3 ? 1 : 0;
    view.cutId = view.lens = i === 2 ? 'trackside' : i === 3 ? 'aerial' : 'chase';
    sky.update(view, time, night ? 'night' : 'day', 1 - night, { rainfall: wet } as WeatherSample, 'auto', false);
    lamps.update(survey, night, view.pivot, 180);
    effects.update([car], car, view, time, wet, sky.wind, night, 180, false, false);
    if (i === 0) await lens.prepare(renderer, scene, view);
    dofWidth = ssrWidth = 0;
    lens.render(renderer, scene, view, car, true, night, wet, time, [car]);
    // First dry frame primes the conditional passes on small targets. Only
    // the wet chase and trackside shots need reflections, and only trackside needs DoF.
    const scale = quality === 'high' ? 1 : .5;
    const expectedDof = detailed ? [32, 0, 320, 0, 0][i] : 0;
    const expectedSsr = detailed ? [32, 320, 320, 0, 0][i] * scale : 0;
    if (dofWidth !== expectedDof || ssrWidth !== expectedSsr) {
      throw Error(`Unexpected post-processing targets on frame ${i}: DoF ${dofWidth}, SSR ${ssrWidth}`);
    }
    const frame = await renderer.readRenderTargetPixelsAsync(target, 0, 0, 320, 180);
    if (!frame.some((v, j) => j % 4 !== 3 && v > 64)) throw Error('Empty frame ' + i);
    if (wet === 0) {
      const start = await read(1, 'start');
      if (start.filter((x, j) => j % 4 === 3 && x > 0).length !== 63 ||
        Math.abs(start[2] - 1.9211845) > 1e-4) throw Error('SkidSpark mismatch with native NOR sample');
    }
    if (i === 1 && Math.abs((await read(2, 'plume'))[2] - 3.853723) > 1e-4) throw Error('Spray mismatch');
  }
  inspector.beginRender = begin;
  renderer.setRenderTarget(null);
  for (const item of [sky, lamps, effects, lens, box.geometry, box.material, plane.geometry, plane.material, target]) {
    item.dispose();
  }
  await renderer.dispose();
  return caps.backend + ', 5 frames, maximum CinemaPrint error ' + error + '/255';
}

check().then(result => { document.body.dataset.result = result; }, error => {
  document.body.dataset.failure = String(error.stack || error);
});
