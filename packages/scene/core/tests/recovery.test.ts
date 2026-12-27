import { expect, test } from 'bun:test';
import type { Replay } from '@stint/replay-core/types';
import type { StintRenderer } from '../renderer';
import { CompilationQueue } from '../compile';
import { RaceViewportHost } from '../../race-host';
import { WorldStage } from '../../world-stage';
import { disposeWorld, getWorld } from '../../world-session';

test('device loss budget follows the canvas across a map-to-venue cut and blocks a third GPU', async () => {
  const root = {} as HTMLElement;
  const element = { closest: () => root, appendChild() {} } as unknown as HTMLElement;
  const doc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const win = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const canvas = () =>
    Object.assign(new EventTarget(), {
      dataset: {},
      style: {},
      remove() {},
      setAttribute() {},
      getContext: () => null,
    });
  const host = new RaceViewportHost({ drivers: [] } as unknown as Replay);
  const losses: boolean[] = [];
  const compiler = new CompilationQueue();
  const view = (mode: 'map' | 'venue') => ({
    mode,
    invalidate() {},
    lost(terminal: boolean) {
      losses.push(terminal);
    },
  });
  const stage = (low: boolean) => {
    const renderer = {
      domElement: undefined as unknown as HTMLCanvasElement,
      onDeviceLost(_event: { reason: string }) {},
      setRenderTarget() {},
      setPixelRatio() {},
      shadowMap: {},
      whenCompiled: () => new Promise<void>((done) => compiler.after(done)),
      afterCompile: (then: () => void) => compiler.after(then),
    };
    getWorld(
      root,
      () =>
        new WorldStage(root, low, async ({ canvas }) => {
          renderer.domElement = canvas;
          return { renderer, stats: {}, dispose() {} } as unknown as StintRenderer;
        }),
    );
    return () => renderer.onDeviceLost({ reason: 'unknown' });
  };
  try {
    Object.defineProperty(globalThis, 'document', { value: { createElement: canvas }, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
    const lose = stage(false);
    const initial = host.acquire(view('map'), element, true);
    const resources = await initial.ready;
    expect(resources.low).toBe(false);
    let released = false;
    resources.cache.set('terrain', { dispose() { released = true; } });
    let complete!: () => void;
    const compiling = compiler.run(() => new Promise<void>((resolve) => { complete = resolve; }));
    lose();
    expect(losses).toEqual([false]);
    expect(released).toBe(false);
    expect(resources.fleet.group.children.length).toBeGreaterThan(0);
    complete();
    await compiling;
    expect(released).toBe(true);
    expect(resources.fleet.group.children).toHaveLength(0);
    initial.release();
    const loseAgain = stage(true);
    const retry = host.acquire(view('map'), element, true);
    expect((await retry.ready).low).toBe(true);
    retry.release();
    // A newly mounted replay can inherit a device already downgraded by another view.
    const nextHost = new RaceViewportHost({ drivers: [] } as unknown as Replay);
    try {
      const inherited = nextHost.acquire(view('venue'), element, true);
      expect((await inherited.ready).low).toBe(true);
      inherited.release();
    } finally {
      nextHost.dispose();
    }
    const venue = host.acquire(view('venue'), element, true);
    expect((await venue.ready).low).toBe(true);
    loseAgain();
    expect(losses).toEqual([false, true]);
    venue.release();
    const fallback = host.acquire(view('map'), element, true);
    await expect(fallback.ready).rejects.toThrow('Showing the circuit map');
    fallback.release();
  } finally {
    host.dispose();
    disposeWorld(root);
    if (doc) Object.defineProperty(globalThis, 'document', doc);
    else Reflect.deleteProperty(globalThis, 'document');
    if (win) Object.defineProperty(globalThis, 'window', win);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('failed acquisition before registration does not poison the next view', async () => {
  const host = new RaceViewportHost({} as Replay);
  let attempts = 0;
  host.open = async () => {
    throw Error('attempt ' + ++attempts);
  };
  for (let i = 1; i <= 2; i++) {
    const lease = host.acquire({ mode: 'map', invalidate() {}, lost() {} }, {} as HTMLElement, true);
    await expect(lease.ready).rejects.toThrow('attempt ' + i);
    lease.release();
  }
});
