import { loadTrack } from '@stint/replay-core/catalog';
import { dataUrl } from '@stint/replay-core/assets';
import type { Track } from '@stint/replay-core/types';
import type { Survey } from './surface-compiler';
import type { AtlasMesh } from './mesh';
import { mapSource, type CircuitEdgeDocument } from './document';

function cache<T>(spawn: () => Worker, suffix: string, pathsOnly = false) {
  const pending = new Map<string, Promise<T | null>>();
  return (track: Track) => {
    const source = mapSource(track);
    if (!source) return Promise.resolve(null);
    const key = JSON.stringify(source);
    const known = pending.get(key);
    if (known) return known;
    const job = new Promise<T | null>((resolve) => {
      const worker = spawn();
      const finish = (result: T | null) => {
        clearTimeout(timer);
        worker.terminate();
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 30000);
      worker.onmessage = (e) => finish(e.data);
      worker.onerror = (event) => {
        event.preventDefault();
        finish(null);
      };
      worker.postMessage({ track: source, url: dataUrl('maps/' + source.id + suffix), pathsOnly });
    }).catch(() => null);
    pending.set(key, job);
    if (pending.size > 3) pending.delete(pending.keys().next().value!);
    void job.then((data) => {
      if (!data && pending.get(key) === job) pending.delete(key);
    });
    return job;
  };
}
const surfaceWorker = () => new Worker(new URL('./surface.worker.ts', import.meta.url));
export const preloadSurface = cache<Survey>(surfaceWorker, '.surface.geojson.gz');
export const preloadPaths = cache<CircuitEdgeDocument>(surfaceWorker, '.surface.geojson.gz', true);
export const preloadAtlas = cache<AtlasMesh>(
  () => new Worker(new URL('./mesh.worker.ts', import.meta.url)),
  '.json',
);

/** Prewarm a named circuit before its race session exists. */
export async function preload(circuitID: string, signal?: AbortSignal) {
  const track = await loadTrack(circuitID, signal);
  signal?.throwIfAborted();
  return preloadSurface(track);
}
