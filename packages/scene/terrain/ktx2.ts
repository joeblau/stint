import type { Texture, WebGPURenderer } from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { dataUrl } from '@stint/replay-core/assets';

const pools = new WeakMap<WebGPURenderer, { loader: KTX2Loader; users: number }>();

/** Share transcoders between the car fleet and progressive venue layers.
 * Let pending jobs settle before disposing their worker pool. Terminating a
 * worker mid-job leaves KTX2Loader.parse callers waiting indefinitely. */
export async function decodeKTX2(renderer: WebGPURenderer, bytes: ArrayBuffer, basisPath = dataUrl('basis/')): Promise<Texture> {
  let pool = pools.get(renderer);
  if (!pool) {
    const loader = new KTX2Loader().setWorkerLimit(3).setTranscoderPath(basisPath).detectSupport(renderer);
    pool = { loader, users: 0 };
    pools.set(renderer, pool);
  }
  pool.users++;
  try {
    const start = performance.now();
    const result = await new Promise<Texture>((resolve, reject) => pool.loader.parse(bytes, resolve, reject));
    if (typeof window !== 'undefined' && '__stintBench' in window) performance.measure('stint:ktx2', { start });
    return result;
  } finally {
    if (--pool.users === 0) {
      pool.loader.dispose();
      pools.delete(renderer);
    }
  }
}
