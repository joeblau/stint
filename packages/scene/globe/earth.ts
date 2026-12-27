import {
  AmbientLight, DirectionalLight, Mesh, MeshBasicNodeMaterial, PerspectiveCamera, PlaneGeometry, QuadMesh,
  RenderTarget, RepeatWrapping, Scene, SphereGeometry, TextureLoader, type Group,
} from 'three/webgpu';
import { texture } from 'three/tsl';
import { dataUrl } from '@stint/replay-core/assets';
import type { Circuit, Track } from '@stint/replay-core/types';
import { compileScene } from '../core';
import { acquireWorld } from '../world-stage';
import type { MapDisplay } from '../map/atlas';
import { createBasemap } from '../map/webgpu';
import { atmosphereMaterial, planetMaterial } from './materials';
import { disposeJet, loadJet, poseJet } from './jet';
import { createRoutes } from './ribbons';
import type { Frame } from './view';

const rad = Math.PI / 180;

export async function createEarth(surface: HTMLElement, circuits: Circuit[], invalidate: () => void,
  signal: AbortSignal, retry: () => Promise<void>, fallback: () => void, attempt = 0) {
  const world = await acquireWorld(surface, 'globe', signal, attempt > 0, invalidate, failed => {
    if (failed || attempt > 0) fallback();
    else void retry().catch(fallback);
  });
  signal.throwIfAborted();
  if (!world) return null;
  const { canvas, core } = world;
  const { renderer } = core;
  renderer.setClearColor(0, 0);
  const camera = new PerspectiveCamera(30, 1, .05, 12);
  camera.position.z = 7;
  const scene = new Scene();
  const atmosphere = new Mesh(new PlaneGeometry(2.95, 2.95), atmosphereMaterial());
  scene.add(atmosphere);
  let disposed = false;
  const loader = new TextureLoader();
  const maps = ['daymap', 'nightmap', 'clouds'].map(name => {
    const t = loader.load(dataUrl('globe/2k_earth_' + name + '.jpg'), () => {
      if (!disposed) invalidate();
    });
    t.wrapS = RepeatWrapping;
    t.anisotropy = Math.min(4, core.capabilities.maxAnisotropy);
    return t;
  });
  const earth = new Mesh(new SphereGeometry(1, 256, 160), planetMaterial(maps[0], maps[1], maps[2]));
  const sky = new AmbientLight(0xffffff, .7);
  const sun = new DirectionalLight(0xfffcf8, 1.2);
  sun.position.set(-.5, .6, 1.3);
  const routes = createRoutes(circuits);
  scene.add(earth, sky, sun, routes.group);
  let jet: Group | undefined;
  let load: Promise<void> | undefined;
  function prepareJet() {
    return load ??= loadJet().then(model => {
      if (disposed) return disposeJet(model);
      jet = model;
      model.visible = false;
      scene.add(model);
      invalidate();
    });
  }

  let local: ReturnType<typeof createBasemap> | undefined;
  let track: Track | undefined;
  function setTrack(next?: Track) {
    if (track === next) return;
    local?.dispose();
    track = next;
    local = next ? createBasemap(renderer, next, invalidate) : undefined;
  }
  // A single transient render target is needed only inside the handoff band.
  let blend: { target: RenderTarget; quad: QuadMesh; material: MeshBasicNodeMaterial } | undefined;
  function releaseTarget() {
    if (!blend) return;
    blend.target.dispose();
    blend.material.dispose();
    blend = undefined;
  }

  function draw(frame: Frame, selected: Circuit | null, completed: ReadonlySet<string>,
                display?: MapDisplay, mapOpacity = 0) {
    if (!world?.active) return;
    const { cx, cy, width, height, cameraRadius } = frame;
    const dpr = Math.min(window.devicePixelRatio || 1, attempt ? 1 : 2, Math.sqrt(4_000_000 / (width * height)));
    const w = Math.floor(width * dpr), h = Math.floor(height * dpr);
    if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(width, height, false);
    if (mapOpacity === 1 || mapOpacity === 0) releaseTarget();
    if (local && display && mapOpacity === 1) {
      local.draw(display);
      return;
    }
    camera.position.z = cameraRadius;
    camera.near = Math.max(1e-5, (cameraRadius - 1) * .05);
    camera.far = cameraRadius + 2;
    camera.fov = 2 * Math.atan(height / (2 * frame.focal)) / rad;
    camera.setViewOffset(width, height, width / 2 - cx, height / 2 - cy, width, height);
    atmosphere.scale.setScalar(cameraRadius / Math.sqrt(cameraRadius ** 2 - 1));
    earth.rotation.set(frame.lat * rad, -Math.PI * .5 - frame.lon * rad, 0);
    routes.update(frame, selected, completed, dpr);
    if (jet) poseJet(jet, frame);
    renderer.setClearColor(0, 0);
    renderer.render(scene, camera);
    if (local && display && mapOpacity > 0) {
      if (!blend) {
        const target = new RenderTarget(w, h);
        const material = new MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false });
        material.colorNode = texture(target.texture);
        blend = { target, quad: new QuadMesh(material), material };
      }
      blend.target.setSize(w, h);
      renderer.setRenderTarget(blend.target);
      try { local.draw(display); }
      finally { renderer.setRenderTarget(null); }
      blend.material.opacity = mapOpacity;
      renderer.autoClear = false;
      try { blend.quad.render(renderer); }
      finally { renderer.autoClear = true; }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    local?.dispose();
    releaseTarget();
    routes.dispose();
    for (const map of maps) map.dispose();
    if (jet) disposeJet(jet);
    for (const mesh of [earth, atmosphere]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    world?.release();
  }
  try { await compileScene(renderer, scene, camera, signal); }
  catch (error) { dispose(); throw error; }
  return { scene, camera, draw, setTrack, setPaused: world.setPaused, prepareJet, setFlownTrail: routes.setFlownTrail,
    backend: core.capabilities.backend, dispose };
}
