import type { Track } from '@stint/replay-core/types';
import { toGeo, toLocal } from '@stint/replay-core/road';
import { Projection, limit } from './camera';
import { tileCredit, type MapDisplay, type Atlas } from './atlas';
import type { Coordinate } from './surface';
import type { Rect } from './layers';

interface Tile extends Rect {
  x: number;
  y: number;
  z: number;
  key: string;
  image: boolean;
}
const radians = Math.PI / 180;
const merc = (lat: number) =>
  (1 - Math.asinh(Math.tan(limit(lat, -85.0511, 85.0511) * radians)) / Math.PI) / 2;
const latitude = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / radians;

export function visibleTiles(track: Track, display: MapDisplay, local?: Rect) {
  const { width, height, view, satellite: image } = display;
  const projection = new Projection(view, display);
  const corners = [
    [0, 0],
    [width, 0],
    [width, height],
    [0, height],
  ].map(([x, y]) => projection.unproject(x, y));
  const xs = corners.map((p) => p.x),
    zs = corners.map((p) => p.z);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs),
    z0 = Math.min(...zs),
    z1 = Math.max(...zs);
  if (local && x0 >= local.x0 && x1 <= local.x1 && z0 >= local.z0 && z1 <= local.z1) return [];
  const { lon, lonMetersPerDeg } = track.origin;
  const world = lonMetersPerDeg * 360;
  const a = (lon + 180) / 360 + x0 / world,
    b = (lon + 180) / 360 + x1 / world;
  const c = merc(toGeo(track, 0, z0)[1]),
    d = merc(toGeo(track, 0, z1)[1]);
  let z = limit(Math.round(Math.log2((view.ppm * world) / 512)), 7, 18);
  // Coarsen before enqueuing. Bound work even near a tilted horizon.
  while (z > 7 && ((b - a) * 2 ** z + 2) * ((d - c) * 2 ** z + 2) > 80) z--;
  const n = 2 ** z,
    tiles: Tile[] = [];
  const cx = ((a + b) * n) / 2,
    cy = ((c + d) * n) / 2;
  for (
    let i = Math.max(Math.floor(a * n), Math.floor(cx) - 8);
    i <= Math.min(Math.floor(b * n), Math.floor(cx) + 8);
    i++
  )
    for (
      let j = Math.max(0, Math.floor(c * n), Math.floor(cy) - 8);
      j <= Math.min(n - 1, Math.floor(d * n), Math.floor(cy) + 8);
      j++
    ) {
      const x = ((i % n) + n) % n;
      const left = (i / n - (lon + 180) / 360) * world,
        top = toLocal(track, lon, latitude(j / n))[1];
      const right = left + world / n,
        bottom = toLocal(track, lon, latitude((j + 1) / n))[1];
      if (local && left >= local.x0 && right <= local.x1 && top >= local.z0 && bottom <= local.z1) continue;
      tiles.push({
        x,
        y: j,
        z,
        key: [image, z, x, j].join('/'),
        image,
        x0: left,
        z0: top,
        x1: right,
        z1: bottom,
      });
    }
  return tiles
    .sort((a, b) => Math.hypot(a.x0 - view.x, a.z0 - view.z) - Math.hypot(b.x0 - view.x, b.z0 - view.z))
    .slice(0, 96);
}

async function decodeVector(bytes: ArrayBuffer, tile: Tile) {
  const [{ VectorTile, classifyRings }, { default: Pbf }] = await Promise.all([
    import('@mapbox/vector-tile'),
    import('pbf'),
  ]);
  const { layers } = new VectorTile(new Pbf(new Uint8Array(bytes)));
  const atlas: Atlas = {
    blocks: [],
    parks: [],
    trees: [],
    water: [],
    rivers: [],
    paths: [],
    streets: [],
    avenues: [],
    rail: [],
    buildings: [],
    sources: [],
  };
  for (const [name, layer] of Object.entries(layers)) {
    if (!['landcover', 'landuse', 'water', 'waterway', 'building', 'transportation', 'roads'].includes(name))
      continue;
    const point = ({ x, y }: { x: number; y: number }): Coordinate => [
      tile.x0 + (x / layer.extent) * (tile.x1 - tile.x0),
      tile.z0 + (y / layer.extent) * (tile.z1 - tile.z0),
    ];
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i),
        kind = String(f.properties.class ?? f.properties.kind ?? '');
      if (f.type === 3) {
        for (const rings of classifyRings(f.loadGeometry())) {
          const poly = rings.map((r) => r.map(point));
          if (name === 'building')
            atlas.buildings.push({
              height: Number(f.properties.render_height ?? f.properties.height) || 6,
              rings: poly,
            });
          else
            atlas[
              name === 'water'
                ? 'water'
                : /wood|forest/.test(kind)
                  ? 'trees'
                  : /park|grass/.test(kind)
                    ? 'parks'
                    : 'blocks'
            ].push(poly);
        }
      } else if (f.type === 2) {
        const key =
          name === 'waterway'
            ? 'rivers'
            : /rail/.test(kind)
              ? 'rail'
              : /primary|motorway|trunk/.test(kind)
                ? 'avenues'
                : /path|pedestrian/.test(kind)
                  ? 'paths'
                  : 'streets';
        for (const line of f.loadGeometry()) atlas[key].push(line.map(point));
      }
    }
  }
  return atlas;
}

export interface TileLayer {
  bytes: number;
  show(visible: boolean): void;
  dispose(): void;
}
type Archive = Pick<import('pmtiles').PMTiles, 'getZxy'>;
export interface TileProviders {
  vector?: string;
  satellite?: string;
  credit?: string;
  online(): boolean;
  openArchive(url: string, lifetime: AbortSignal): Promise<Archive>;
  xyz(url: string, signal: AbortSignal): Promise<Response>;
}
const providers: TileProviders = {
  vector: process.env.NEXT_PUBLIC_STINT_VECTOR_TILES,
  satellite: process.env.NEXT_PUBLIC_STINT_SATELLITE_TILES,
  credit: tileCredit,
  online: () => navigator.onLine,
  xyz: (url, signal) => fetch(url, { signal, credentials: 'omit' }),
  async openArchive(url, lifetime) {
    const { PMTiles, FetchSource } = await import('pmtiles');
    lifetime.throwIfAborted();
    const source = new FetchSource(url);
    // Header and directory reads can be shared by multiple tiles. They have no
    // per-tile signal, so tie them to the active viewport's lifetime instead.
    return new PMTiles({
      getKey: () => source.getKey(),
      getBytes: (offset, length, signal, etag) => source.getBytes(offset, length, signal ?? lifetime, etag),
    });
  },
};
const maxTiles = 96,
  maxBytes = 128 * 1024 * 1024;
export function tileStream(
  track: Track,
  invalidate: () => void,
  mount: (data: ImageBitmap | Atlas, tile: Tile) => TileLayer,
  sources: TileProviders = providers,
) {
  const archives = new Map<string, Promise<Archive>>();
  let lifetime = new AbortController();
  let disposed = false;
  const cache = new Map<string, TileLayer>();
  const pending = new Map<string, AbortController>();
  const failed = new Map<string, number>();
  let used = 0;
  let previous: MapDisplay | undefined, lastBounds: Rect | undefined;
  let wanted: Tile[] = [];
  function backoff(key: string) {
    failed.set(key, Date.now() + 30000);
    if (failed.size > 192) failed.delete(failed.keys().next().value!);
  }
  async function fetchTile(url: string, t: Tile, signal: AbortSignal) {
    let data: ArrayBuffer;
    if (/\.pmtiles($|\?)/i.test(url)) {
      let opening = archives.get(url);
      if (!opening) {
        opening = sources.openArchive(url, lifetime.signal);
        archives.set(url, opening);
        void opening.catch(() => {
          if (archives.get(url) === opening) archives.delete(url);
        });
      }
      const archive = await opening;
      signal.throwIfAborted();
      const response = await archive.getZxy(t.z, t.x, t.y, signal);
      if (!response) throw Error('Empty tile');
      data = response.data;
    } else {
      const src = url.replace('{z}', String(t.z)).replace('{x}', String(t.x)).replace('{y}', String(t.y));
      const response = await sources.xyz(src, signal);
      if (!response.ok) throw Error('Tile unavailable');
      data = await response.arrayBuffer();
    }
    signal.throwIfAborted();
    return t.image
      ? createImageBitmap(new Blob([data]), { imageOrientation: 'flipY' })
      : decodeVector(data, t);
  }
  function stop() {
    lifetime.abort();
    lifetime = new AbortController();
    archives.clear();
    for (const layer of cache.values()) layer.show(false);
    for (const ctl of pending.values()) ctl.abort();
    pending.clear();
    previous = undefined;
    wanted = [];
  }
  return {
    stop,
    get stats() {
      return { tiles: cache.size, bytes: used, requests: pending.size };
    },
    update(display: MapDisplay, local?: Rect) {
      const url = (display.satellite ? sources.satellite : sources.vector)?.trim();
      if (disposed || !url || !sources.credit?.trim() || !sources.online()) {
        if (previous) stop();
        return false;
      }
      if (
        previous?.view !== display.view ||
        previous.satellite !== display.satellite ||
        previous.width !== display.width ||
        previous.height !== display.height ||
        lastBounds !== local
      ) {
        previous = display;
        lastBounds = local;
        wanted = visibleTiles(track, display, local);
        const keys = new Set(wanted.map((t) => t.key));
        for (const [key, layer] of cache) layer.show(keys.has(key));
        for (const [key, ctl] of pending)
          if (!keys.has(key)) {
            ctl.abort();
            pending.delete(key);
          }
      }
      let visible = false;
      const now = Date.now();
      for (const tile of wanted) {
        const key = tile.key,
          layer = cache.get(key);
        if (layer) {
          cache.delete(key);
          cache.set(key, layer);
          visible = true;
          continue;
        }
        if (pending.size >= 6 || pending.has(key) || (failed.get(key) ?? 0) > now) continue;
        const ctl = new AbortController();
        pending.set(key, ctl);
        void fetchTile(url, tile, ctl.signal)
          .then((data) => {
            if (ctl.signal.aborted) {
              if ('close' in data) data.close();
              return;
            }
            const layer = mount(data, tile);
            if (!Number.isSafeInteger(layer.bytes) || layer.bytes < 0 || layer.bytes > maxBytes) {
              layer.dispose();
              backoff(key);
              return;
            }
            cache.set(key, layer);
            used += layer.bytes;
            while (cache.size > maxTiles || used > maxBytes) {
              const [old, asset] = cache.entries().next().value!;
              cache.delete(old);
              asset.dispose();
              used -= asset.bytes;
              // Avoid eviction/refetch livelock for a set larger than the byte limit.
              if (wanted.some((t) => t.key === old)) backoff(old);
            }
          })
          .catch(() => {
            if (!ctl.signal.aborted) backoff(key);
          })
          .finally(() => {
            if (pending.get(key) === ctl) {
              pending.delete(key);
              invalidate();
            }
          });
      }
      return visible;
    },
    dispose() {
      disposed = true;
      stop();
      for (const entry of cache.values()) entry.dispose();
      cache.clear();
      used = 0;
      failed.clear();
    },
  };
}
