import type { WebGPURenderer } from 'three/webgpu';

interface RecoveryOptions {
  signal?: AbortSignal;
  attempt?: number;
  /** The viewport owns its scene. Rebuild it with a fresh canvas at low quality. */
  retry: (quality: 'low') => void | Promise<void>;
  fallback: () => void | Promise<void>;
}

function notify(canvas: HTMLCanvasElement) {
  const doc = canvas.ownerDocument;
  if (!doc?.body) return;
  const notice = doc.createElement('div');
  notice.setAttribute('role', 'status');
  notice.textContent = 'Graphics were interrupted. Switching to a simpler view.';
  notice.style.cssText =
    'position:fixed;z-index:9998;bottom:72px;left:50%;transform:translateX(-50%);' +
    'pointer-events:none;background:#17191fee;color:white;border-radius:12px;padding:12px;font-size:14px';
  doc.body.appendChild(notice);
  setTimeout(() => notice.remove(), 5000);
}

/** The r188 backend forwards device.lost and webglcontextlost to onDeviceLost. */
export function attachDeviceRecovery(renderer: WebGPURenderer, options: RecoveryOptions) {
  const { signal, retry, fallback, attempt = 0 } = options;
  const canvas = renderer.domElement;
  const previous = renderer.onDeviceLost;
  let done = false;
  function detach() {
    done = true;
    signal?.removeEventListener('abort', detach);
    canvas.removeEventListener('webglcontextlost', lost);
    canvas.removeEventListener('webglcontextrestored', restored);
    if (renderer.onDeviceLost === onDeviceLost) renderer.onDeviceLost = previous;
  }
  async function recover() {
    if (done || signal?.aborted) return;
    detach();
    if (!attempt) {
      try {
        await retry('low');
        return;
      } catch {
        /* A failed initialization exhausts this viewport's retry. */
      }
    }
    notify(canvas);
    try {
      await fallback();
    } catch (error) {
      console.warn('Unable to restore simplified view', error);
    }
  }
  function onDeviceLost(info: Parameters<typeof previous>[0]) {
    if (info.reason !== 'destroyed') void recover();
  }
  function lost(event: Event) {
    event.preventDefault();
    void recover();
  }
  function restored() {
    // A restored context cannot reuse stale buffers. Coalesce with an in-progress recovery.
    void recover();
  }
  if (signal?.aborted) return detach;
  renderer.onDeviceLost = onDeviceLost;
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);
  signal?.addEventListener('abort', detach, { once: true });
  return detach;
}
