import type { Camera, Scene, WebGPURenderer } from 'three/webgpu';

/** r188 compiles in small batches. A queued draw still owns its geometry,
 * material and attachments, even when the view has already unmounted. */
export class CompilationQueue {
  private active = 0;
  private readonly pending: Array<() => void> = [];

  async run(start: () => Promise<void>) {
    this.active++;
    try {
      await start();
    } finally {
      this.active--;
      while (!this.active && this.pending.length) {
        const next = this.pending.shift()!;
        try {
          next();
        } catch (error) {
          // Failure of one release must not strand the next viewport.
          console.warn('Deferred graphics cleanup failed', error);
        }
      }
    }
  }

  after(callback: () => void) {
    if (this.active) this.pending.push(callback);
    else callback();
  }
}

/** Hold the caller's scene alive until GPU preparation completes, including during cancellation. */
export async function compileScene(renderer: WebGPURenderer, scene: Scene, camera: Camera, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await renderer.compileAsync(scene, camera);
  signal?.throwIfAborted();
}
