import type { WebGPURenderer } from "three/webgpu";

export const itinerary = [
  "monza", "monaco", "spafrancorchamps", "yasmarina", "miami", "lasvegas",
  "suzuka", "silverstone", "singapore", "baku", "monza",
] as const;

export class Intervals {
  private readonly samples = new Float64Array(30_000);
  private cursor = 0;
  private previous = -1;
  push(time: number) {
    if (this.previous >= 0) this.samples[this.cursor++ % this.samples.length] = time - this.previous;
    this.previous = time;
  }
  stats() {
    const values = this.samples.slice(0, this.cursor).sort();
    return {
      count: values.length,
      p50Ms: percentile(values, .5), p95Ms: percentile(values, .95),
      maxMs: values.at(-1) ?? null, hitches: values.filter(n => n > 50).length,
    };
  }
}

export function percentile(sorted: ArrayLike<number>, p: number): number | null {
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

// Three.js r188's WebGPU shadow pass has a depth-only render target.
// Sampling a GPU timer must work even when no colour attachment exists.
export function passLabel(
  target: { texture?: { name: string }; depthTexture?: { name: string } | null } | null,
  sceneName?: string, cameraName?: string,
) {
  if (!target?.texture && target?.depthTexture) return target.depthTexture.name || "shadow";
  return target?.texture?.name || sceneName || cameraName || (target ? "offscreen" : "display");
}

/** Reproducible random forward and reverse jumps. Alternate 30 s chunks so
 * every sample exercises a different chunk within the six-entry LRU. */
export function seekTimes(seed = 2026) {
  return Array.from({ length: 20 }, (_, i) => {
    seed = Math.imul(1664525, seed) + 1013904223 >>> 0;
    return (i % 2 ? 30 : 60) + 1 + (seed % 20_000_000) / 1e6;
  });
}

export const tracked = [
  "geometries", "textures", "renderTargets", "computeBuffers", "uniformBuffers", "pipelines", "renderers",
] as const;
export type AudioStats = { quanta: number; maxUs: number | null; p95Us: number | null; underruns: number };
export const handles = ["ImageBitmap", "AbortController", "ResizeObserver", "AudioBuffer"] as const;
export type HeapSample = {
  heapBytes: number | null;
  retained: Record<typeof handles[number], number> | null;
};
export type Snapshot = ReturnType<Probe["snapshot"]> & HeapSample & { id: string };
export type Report = {
  version: 1;
  target: "mac-chromium" | "mac-webkit" | "ipad-safari";
  agent: string;
  backend: string;
  durationSeconds: number;
  cold: {
    mapMs: number; chaseMs: number; transferBytes: number; deferredBytes: number;
    meshoptMs: number | null; ktx2Ms: number | null; compileMs: number | null;
    throttled: boolean;
  };
  frames: ReturnType<Intervals["stats"]>;
  seekMs: number[];
  memory: Snapshot[];
  audio: AudioStats;
  gpuPassMs: Record<string, number>;
};

type ShaderStage = { id: number; name: string; code: string };
type CachedPipeline = {
  usedTimes: number;
  vertexProgram?: ShaderStage;
  fragmentProgram?: ShaderStage;
  computeProgram?: ShaderStage;
};
const pipelineIds = new WeakMap<CachedPipeline, number>();
let lastPipelineId = 0;

/** Optional diagnostics for comparing two visits to the same venue. IDs
 * distinguish a surviving pipeline from an equivalent, newly compiled one.
 * Keep only names and counts so a report cannot retain a GPU resource. */
export function pipelineInventory(renderer: WebGPURenderer) {
  type Owner = {
    pipeline?: CachedPipeline;
    material: { name: string; type: string };
    object: { name: string; type: string; parent?: { name: string } };
  };
  const internal = renderer as unknown as {
    _pipelines?: { caches: Map<string, CachedPipeline> };
    _objects?: { _renderObjects: Set<Owner> };
  };
  const owners = new Map<CachedPipeline, Set<string>>();
  for (const { pipeline, material, object } of internal._objects?._renderObjects ?? []) {
    if (!pipeline) continue;
    let list = owners.get(pipeline);
    if (!list) owners.set(pipeline, list = new Set());
    list.add([object.parent?.name, object.name || object.type, material.name || material.type].filter(Boolean).join("/"));
  }
  const stage = (s?: ShaderStage) => s && ({ id: s.id, name: s.name, bytes: s.code.length });
  return Array.from(internal._pipelines?.caches.values() ?? [], p => {
    if (!pipelineIds.has(p)) pipelineIds.set(p, ++lastPipelineId);
    return {
      id: pipelineIds.get(p), uses: p.usedTimes, owners: [...(owners.get(p) ?? [])].sort(),
      compute: stage(p.computeProgram), vertex: stage(p.vertexProgram), fragment: stage(p.fragmentProgram),
    };
  });
}

export class Probe {
  readonly renderers = new Set<WebGPURenderer>();
  readonly ended = new WeakMap<WebGPURenderer, () => void>();
  private gpu = new Map<string, { total: number; count: number }>();
  readonly audio: AudioStats = { quanta: 0, underruns: 0, maxUs: null, p95Us: null };
  private recording = false;
  private frames = new Intervals();
  private token = 0;
  private previousDraws = 0;
  private active?: WebGPURenderer;
  private readonly pipelineStats = new URLSearchParams(window.location.search).get("pipelineStats") === "1";

  constructor() {
    window.addEventListener("stint:renderer", this.onRenderer);
    window.addEventListener("stint:audio", this.onAudio);
  }

  private onAudio = (e: Event) => {
    if (!this.recording) return;
    const data = (e as CustomEvent<AudioStats>).detail;
    this.audio.quanta += data.quanta;
    this.audio.underruns += data.underruns;
    for (const field of ["maxUs", "p95Us"] as const) {
      if (data[field] != null) this.audio[field] = Math.max(this.audio[field] ?? 0, data[field]);
    }
  };

  private onRenderer = (e: Event) => {
    const { renderer, dispose } = (e as CustomEvent<{ renderer: WebGPURenderer; dispose: boolean }>).detail;
    if (dispose) {
      this.renderers.delete(renderer);
      this.ended.get(renderer)?.();
      if (renderer === this.active) this.active = undefined;
    } else {
      this.active = renderer;
      this.renderers.add(renderer);
      this.ended.set(renderer, this.instrument(renderer));
    }
  };

  private instrument(renderer: WebGPURenderer) {
    // r188's backend timers use GPUQuerySet if timestamp-query is available.
    // Sample one frame in 60 and never await a GPU readback on the display path.
    const { backend, inspector } = renderer;
    const timers = new Map<string, { timer: object; name: string }>();
    const begin = (uid: string, name: string) => {
      const timer = backend.beginTimer();
      if (timer) timers.set(uid, { timer, name });
    };
    const finish = (uid: string) => {
      const entry = timers.get(uid);
      if (!entry) return;
      timers.delete(uid);
      void backend.endTimer(entry.timer).then(value => {
        if (!value) return;
        const stat = this.gpu.get(entry.name) ?? { count: 0, total: 0 };
        stat.total += value.delta;
        stat.count++;
        this.gpu.set(entry.name, stat);
      }).catch(() => { /* Device loss also invalidates outstanding timestamp queries. */ });
    };
    const { beginRender, finishRender, beginCompute, finishCompute } = inspector;
    const probe = this;
    inspector.beginRender = function (uid, scene, camera, target) {
      beginRender.call(this, uid, scene, camera, target);
      if (probe.recording && renderer.info.frame % 60 === 0)
        begin(uid, passLabel(target, scene?.name, camera?.name));
    };
    inspector.finishRender = function (uid) {
      finish(uid);
      finishRender.call(this, uid);
    };
    inspector.beginCompute = function (uid, node) {
      beginCompute.call(this, uid, node);
      if (probe.recording && renderer.info.frame % 60 === 0) begin(uid, node?.name || "compute");
    };
    inspector.finishCompute = function (uid) {
      finish(uid);
      finishCompute.call(this, uid);
    };
    const compile = renderer.compileAsync;
    renderer.compileAsync = async function (...args) {
      const start = performance.now();
      const result = await compile.apply(this, args);
      performance.measure("stint:compile", { start });
      return result;
    };
    return () => {
      Object.assign(inspector, { beginRender, finishRender, beginCompute, finishCompute });
      renderer.compileAsync = compile;
    };
  }

  private frame = (time: number) => {
    // Only count real rendered frames. A hot rAF loop over a stalled renderer
    // must not accidentally pass a 60 fps target.
    const draws = this.active?.info.render.calls;
    if (draws != null && this.previousDraws !== draws) {
      this.frames.push(time);
      this.previousDraws = draws;
    }
    this.token = requestAnimationFrame(this.frame);
  };

  start() {
    this.recording = true;
    this.token = requestAnimationFrame(this.frame);
  }
  stop() {
    this.recording = false;
    cancelAnimationFrame(this.token);
    return this.frames.stats();
  }
  gpuPassMs() {
    return Object.fromEntries([...this.gpu].map(([name, { total, count }]) => [name, total / count]));
  }
  snapshot() {
    const counts = {
      geometries: 0, textures: 0, renderTargets: 0, computeBuffers: 0, uniformBuffers: 0, pipelines: 0,
      renderers: this.renderers.size, drawCalls: 0, triangles: 0, bytes: 0,
    };
    for (const renderer of this.renderers) {
      const { memory, render } = renderer.info;
      counts.geometries += memory.geometries;
      counts.textures += memory.textures;
      counts.renderTargets += memory.renderTargets;
      counts.computeBuffers += memory.storageAttributes + memory.indirectStorageAttributes;
      counts.uniformBuffers += memory.uniformBuffers;
      // Count cached render + compute pipelines, distinct from shader stages.
      const internals = renderer as unknown as { _pipelines?: { caches: Map<string, unknown> } };
      counts.pipelines += internals._pipelines?.caches.size ?? memory.programs;
      counts.drawCalls += render.drawCalls;
      counts.triangles += render.triangles;
      counts.bytes += memory.total;
    }
    return this.pipelineStats
      ? { ...counts, pipelineStats: Array.from(this.renderers, pipelineInventory) }
      : counts;
  }
  dispose() {
    this.stop();
    window.removeEventListener("stint:renderer", this.onRenderer);
    window.removeEventListener("stint:audio", this.onAudio);
    for (const renderer of this.renderers) this.ended.get(renderer)?.();
    this.renderers.clear();
    this.active = undefined;
  }
}

export function transfer() {
  const files = [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")];
  let transferBytes = 0, deferredBytes = 0;
  for (const entry of files) {
    const resource = entry as PerformanceResourceTiming;
    if (/\/(surroundings|stands|city|forest)[-.]/.test(resource.name)) deferredBytes += resource.transferSize;
    else transferBytes += resource.transferSize;
  }
  const elapsed = (kind: string) => {
    const spans = performance.getEntriesByName("stint:" + kind, "measure");
    return spans.length ? spans.reduce((n, entry) => n + entry.duration, 0) : null;
  };
  return { transferBytes, deferredBytes, meshoptMs: elapsed("meshopt"), ktx2Ms: elapsed("ktx2"), compileMs: elapsed("compile") };
}
