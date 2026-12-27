import { AmbientLight, PerspectiveCamera, Scene } from 'three/webgpu';
import { createDemo } from '@stint/replay-core/demo';
import { CarFleet } from '../../cars';
import { attachDeviceRecovery, compileScene, createStintRenderer, StintRenderPipeline } from '..';

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function stress() {
  const replay = createDemo(await (await fetch('/stint/data/tracks/monza.json')).json());
  const field = replay.sample(10)!.cars;
  if (field.length !== 22) throw Error('Expected 22 drivers');
  const backend = new URLSearchParams(location.search).get('backend');
  for (let i = 0; i < 10; i++) {
    const controller = new AbortController();
    const { signal } = controller;
    const canvas = document.createElement('canvas');
    document.body.replaceChildren(canvas);
    const core = await createStintRenderer({ canvas, signal });
    const { renderer, capabilities } = core;
    if (!renderer || capabilities.backend !== backend) throw Error('Required backend unavailable: ' + backend);
    renderer.setSize(256, 160, false);
    const fleet = new CarFleet({ mode: 'venue', drivers: replay.drivers, renderer, signal });
    await fleet.ready;
    const scene = new Scene(),
      camera = new PerspectiveCamera(45, 1.6, 0.1, 200);
    camera.position.set(0, 50, -42);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    scene.add(fleet.group, new AmbientLight(0xffffff, 2));
    const pipeline = new StintRenderPipeline(renderer, scene, camera);
    const cars = field.map((car, j) => ({
      ...car,
      x: j % 2 ? 4 : -4,
      y: 0,
      z: 7 * (Math.floor(j / 2) - 5),
      heading: 0,
      visible: true,
      onCircuit: true,
      opacity: j === 1 ? 0.5 : 1,
    }));
    for (let j = 0; j < 2; j++) {
      await frame();
      fleet.update(cars, {
        camera,
        time: 10 + j / 60,
        selectedId: field[0].driver.id,
        showRing: true,
        showTags: true,
        pixelsPerMeter: 3,
        wetness: 0.4,
      });
      pipeline.render();
      if (j === 0) await fleet.loadVenueDetail();
    }
    // Two LODs plus contact shadows, a ring, tags and a fullscreen pass.
    const draws = renderer.info.render.drawCalls;
    if (draws < 9 || draws > 14) throw Error('Unexpected fleet draw count: ' + draws);
    if (i >= 8) {
      let handled = 0;
      const action = new Promise<string>((resolve) => {
        attachDeviceRecovery(renderer, {
          signal,
          attempt: i - 8,
          retry: () => {
            handled++;
            resolve('retry');
          },
          fallback: () => {
            handled++;
            resolve('fallback');
          },
        });
      });
      if (backend === 'webgl2') {
        const gl = (renderer.backend as unknown as { gl: WebGL2RenderingContext }).gl;
        gl.getExtension('WEBGL_lose_context')!.loseContext();
      } else {
        renderer.onDeviceLost({ reason: 'unknown' } as Parameters<typeof renderer.onDeviceLost>[0]);
      }
      if ((await action) !== (i === 8 ? 'retry' : 'fallback') || handled !== 1) throw Error('Duplicate loss recovery');
    }
    pipeline.dispose();
    if (i === 7) {
      // Fast route change while r188's yielding shader compiler still references depth attachments.
      const compiling = compileScene(renderer, scene, camera, signal);
      core.dispose();
      await compiling;
    }
    controller.abort();
    core.dispose();
    await frame();
    const { memory } = renderer.info;
    if (memory.total || memory.geometries || memory.textures || document.querySelector('[data-stint-render-stats]'))
      throw Error('Renderer resources remained after iteration ' + i);
  }
  replay.dispose();
}

stress()
  .then(() => {
    document.title = 'passed';
  })
  .catch((error) => {
    document.title = 'failed';
    console.error(String(error));
  });
