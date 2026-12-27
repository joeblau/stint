import { expect, test } from 'bun:test';
import { PerspectiveCamera, Scene, type WebGPURenderer } from 'three/webgpu';
import {
  AdaptiveResolution,
  attachDeviceRecovery,
  cameraChanged,
  capabilitiesOf,
  CompilationQueue,
  DisplayClock,
  isDetailed,
  StintRenderPipeline,
} from '..';
import { pipelineInventory } from '../../bench/probe';

test('overlapping successful and failed compilation retire resources before another view takes over', async () => {
  const queue = new CompilationQueue();
  const log: string[] = [];
  let done!: () => void;
  const current = queue.run(() => new Promise<void>((resolve) => { done = resolve; }));
  const failed = queue.run(async () => { throw Error('lost'); });
  queue.after(() => log.push('release'));
  queue.after(() => log.push('take over'));
  await expect(failed).rejects.toThrow('lost');
  expect(log).toEqual([]);
  done();
  await current;
  expect(log).toEqual(['release', 'take over']);
  queue.after(() => log.push('idle'));
  expect(log.at(-1)).toBe('idle');
});

test('pipeline diagnostics distinguish retained objects from recompiles without storing shader source', () => {
  const pipeline = { usedTimes: 2, vertexProgram: { name: 'vertex', id: 4, code: 'shader source' } };
  const caches = new Map([['key', pipeline]]);
  const owner = { pipeline, object: { name: 'Front wheels' }, material: { name: 'Rubber' } };
  const renderer = {
    _pipelines: { caches },
    _objects: { _renderObjects: new Set([owner]) },
  } as unknown as WebGPURenderer;
  const [initial] = pipelineInventory(renderer);
  expect(initial.owners).toEqual(['Front wheels/Rubber']);
  expect(initial.vertex?.bytes).toBe(13);
  expect(JSON.stringify(initial)).not.toContain('shader source');
  expect(pipelineInventory(renderer)[0].id).toEqual(initial.id);
  caches.set('key', { ...pipeline });
  expect(pipelineInventory(renderer)[0].id).not.toEqual(initial.id);
});

function windows(controller: AdaptiveResolution, count: number, delta: number) {
  for (let i = 0; i < 45 * count; i++) controller.sample(delta, true);
}

test('resolution steps down, ignores outliers and only recovers after three uninterrupted fast windows', () => {
  const auto = new AdaptiveResolution('auto');
  expect(auto.scale).toBe(0.72);
  windows(auto, 1, 33);
  expect(auto.scale).toBe(0.61);
  windows(auto, 2, 8);
  auto.sample(100, true);
  auto.sample(10, false);
  windows(auto, 2, 8);
  windows(auto, 10, 3);
  windows(auto, 10, 176);
  expect(auto.scale).toBe(0.61);
  windows(auto, 1, 8);
  expect(auto.scale).toBeCloseTo(0.68);
  windows(auto, 30, 8);
  expect(auto.scale).toBe(1);
  windows(auto, 1, 33);
  expect(auto.scale).toBe(0.86);
  const fixed = new AdaptiveResolution('auto', true);
  windows(fixed, 20, 80);
  expect(fixed.scale).toBe(1);
  expect(fixed.size(3840, 2160, 3)).toEqual({ width: 2560, height: 1440 });
  expect(new AdaptiveResolution('low').size(3840, 2160, 3)).toEqual({ width: 1280, height: 720 });
  expect(new AdaptiveResolution('high').size(100, 100, 4)).toEqual({ width: 200, height: 200 });
  expect(isDetailed(capabilitiesOf(null), 'auto')).toBe(false);
});

test('ten mounts release pending frames and visibility listeners, idle changes coalesce and resume starts at zero', () => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const callbacks = new Map<number, FrameRequestCallback>();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const window = new EventTarget();
  let token = 0;
  function frame(time: number) {
    const queued = [...callbacks.values()];
    callbacks.clear();
    queued.forEach((fn) => fn(time));
  }
  try {
    for (const [key, value] of Object.entries({
      document,
      window,
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callbacks.set(++token, callback);
        return token;
      },
      cancelAnimationFrame: (id: number) => callbacks.delete(id),
    })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
    for (let i = 0; i < 10; i++) {
      const calls: number[] = [];
      const abort = new AbortController();
      const clock = new DisplayClock((_, delta) => calls.push(delta), abort.signal);
      clock.invalidate();
      clock.invalidate();
      frame(10);
      frame(12);
      expect(calls).toEqual([0]);
      expect(callbacks.size).toBe(0);
      clock.setContinuous(true);
      frame(18);
      frame(34);
      frame(2000);
      expect(calls).toEqual([0, 0, 16, 175]);
      document.hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      clock.invalidate();
      expect(callbacks.size).toBe(0);
      document.hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      frame(10000);
      expect(calls.at(-1)).toBe(0);
      clock.setActive(false);
      expect(callbacks.size).toBe(0);
      clock.setActive(true);
      expect(callbacks.size).toBe(1);
      abort.abort();
      document.dispatchEvent(new Event('visibilitychange'));
      expect(callbacks.size).toBe(0);
    }
  } finally {
    for (const [key, value] of saved) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  const a = { distance: 0, heading: 0, pitch: 0, lat: 0, lon: 0 };
  expect(cameraChanged(a, { ...a, distance: 0.05 })).toBe(false);
  expect(cameraChanged(a, { ...a, lat: 0.00000011 })).toBe(true);
});

test('WebGL and WebGPU device loss coalesce, retry once at low, then fall back', async () => {
  const canvas = new EventTarget();
  const renderer = { domElement: canvas, onDeviceLost: () => {} } as unknown as WebGPURenderer;
  const calls: string[] = [];
  const options = {
    retry(q: 'low') {
      calls.push(q);
    },
    fallback() {
      calls.push('fallback');
    },
  };
  const simulate = (reason: string) => renderer.onDeviceLost({ reason } as Parameters<typeof renderer.onDeviceLost>[0]);
  attachDeviceRecovery(renderer, options);
  simulate('destroyed');
  expect(calls).toEqual([]);
  const loss = new Event('webglcontextlost', { cancelable: true });
  canvas.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(calls).toEqual(['low']);
  attachDeviceRecovery(renderer, { ...options, attempt: 1 });
  simulate('unknown');
  simulate('unknown');
  expect(calls).toEqual(['low', 'fallback']);
  attachDeviceRecovery(renderer, {
    ...options,
    retry: async () => {
      throw Error('adapter gone');
    },
  });
  simulate('unknown');
  await Promise.resolve();
  expect(calls).toEqual(['low', 'fallback', 'fallback']);
});

test('MRT graph is shared and reserved for adapters with four half-float targets', () => {
  const device = {
    limits: { maxColorAttachments: 4, maxColorAttachmentBytesPerSample: 32, maxTextureDimension2D: 8192 },
  };
  for (const backend of [{ device }, {}]) {
    const renderer = { backend, getMaxAnisotropy: () => 4 } as unknown as WebGPURenderer;
    expect(capabilitiesOf(renderer)).toBe(capabilitiesOf(renderer));
    const graph = new StintRenderPipeline(renderer, new Scene(), new PerspectiveCamera());
    expect(graph.hasMRT).toBe('device' in backend);
    expect(graph.scenePass.renderTarget.textures.length).toBe(graph.hasMRT ? 4 : 1);
    graph.dispose();
  }
});
