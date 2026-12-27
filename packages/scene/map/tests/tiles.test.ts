import { expect, test } from 'bun:test';
import type { Track } from '@stint/replay-core/types';
import { mapAttribution, type MapDisplay } from '../atlas';
import { tileStream, visibleTiles, type TileProviders } from '../tiles';

const track = {
  origin: { lon: 9.2867, lat: 45.6234, lonMetersPerDeg: 77987, latMetersPerDeg: 111144 },
} as Track;
const view = (x = 0): MapDisplay => ({
  width: 600,
  height: 400,
  view: { x, z: 0, ppm: 1, bearing: 0, pitch: 0 },
  daylight: 1,
  wetness: 0,
  pixelRatio: 1,
  satellite: false,
});
const footprint = { x0: -2000, x1: 2000, z0: -2000, z1: 2000 };
const xyz = 'https://maps.invalid/{z}/{x}/{y}.pbf';
const pm = 'https://maps.invalid/archive.pmtiles?v=7';
const empty = () => new ArrayBuffer(0); // protobuf encoding of a vector tile with zero layers
function fixture(bytes = 1024) {
  const requested: string[] = [];
  const disposed: string[] = [];
  const visible = new Set<string>();
  let paints = 0;
  const providers: TileProviders = {
    vector: xyz,
    online: () => true,
    credit: 'Map provider',
    xyz: async (url) => {
      requested.push(url);
      return new Response(empty());
    },
    openArchive: async () => ({ getZxy: async () => ({ data: empty() }) }),
  };
  const stream = tileStream(
    track,
    () => {
      paints++;
    },
    (_, tile) => {
      visible.add(tile.key);
      return {
        bytes,
        show(show) {
          if (show) visible.add(tile.key);
          else visible.delete(tile.key);
        },
        dispose() {
          visible.delete(tile.key);
          disposed.push(tile.key);
        },
      };
    },
    providers,
  );
  return { stream, providers, requested, disposed, visible, paints: () => paints };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function settle(stream: ReturnType<typeof tileStream>, display: MapDisplay) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const visible = stream.update(display);
    if (!stream.stats.requests) return visible;
    await tick();
  }
  throw Error('Tile requests failed to settle');
}

test('uncredited, unconfigured, local and offline views never fetch or leave stale layers visible', async () => {
  const { stream, providers, requested, visible } = fixture();
  const display = view();
  expect(stream.update(display, footprint)).toBeFalse();
  expect(stream.update({ ...display, satellite: true })).toBeFalse();
  providers.credit = '  ';
  expect(stream.update(display)).toBeFalse();
  expect(requested).toHaveLength(0);
  providers.credit = 'Attribution';
  expect(await settle(stream, display)).toBeTrue();
  expect(visible.size).toBeGreaterThan(0);
  const count = requested.length;
  expect(requested.every((url) => /^https:\/\/maps\.invalid\/\d+\/\d+\/\d+\.pbf$/.test(url))).toBeTrue();
  providers.online = () => false;
  expect(stream.update(view(3000))).toBeFalse();
  expect(visible.size).toBe(0);
  expect(requested.length).toBe(count);
  providers.online = () => true;
  expect(stream.update(display)).toBeTrue();
  expect(requested.length).toBe(count);
  stream.dispose();
  expect(stream.update(display)).toBeFalse();
  expect(stream.stats).toEqual({ tiles: 0, bytes: 0, requests: 0 });
});

for (const source of [xyz, pm])
  test(
    'abort stale ' + (source === xyz ? 'XYZ' : 'PMTiles') + ' reads before mounting any late response',
    async () => {
      const { stream, providers, paints } = fixture();
      const signals: AbortSignal[] = [],
        archiveSignals: AbortSignal[] = [];
      const responses: (() => void)[] = [];
      providers.vector = source;
      providers.xyz = (_, signal) =>
        new Promise((resolve) => {
          signals.push(signal);
          responses.push(() => resolve(new Response(empty())));
        });
      providers.openArchive = async (url, life) => {
        expect(url).toBe(pm);
        archiveSignals.push(life);
        return {
          getZxy: (_, x, y, signal) =>
            new Promise((resolve) => {
              expect(x).toBeGreaterThan(0);
              expect(y).toBeGreaterThan(0);
              signals.push(signal!);
              responses.push(() => resolve({ data: empty() }));
            }),
        };
      };
      stream.update({ ...view(), width: 2500, height: 1400 });
      await tick();
      expect(signals).toHaveLength(6);
      const obsolete = signals.slice();
      stream.update(view(10000));
      await tick();
      expect(obsolete.every((s) => s.aborted)).toBeTrue();
      expect(signals.length).toBeGreaterThan(6);
      stream.stop();
      expect(signals.every((s) => s.aborted)).toBeTrue();
      expect(archiveSignals).toHaveLength(source === pm ? 1 : 0);
      expect(archiveSignals.every((s) => s.aborted)).toBeTrue();
      for (const reply of responses) reply();
      await tick();
      expect(stream.stats).toEqual({ tiles: 0, bytes: 0, requests: 0 });
      expect(paints()).toBe(0);
    },
  );

test('bound LRU by both tile count and resident bytes without eviction/refetch loops', async () => {
  for (const bytes of [1, 64 * 1024 * 1024]) {
    const { stream, disposed, requested } = fixture(bytes);
    for (let i = 0; i < 32; i++) {
      await settle(stream, view(i * 3000));
      expect(stream.stats.bytes).toBeLessThanOrEqual(128 * 1024 * 1024);
      expect(stream.stats.tiles).toBeLessThanOrEqual(96);
    }
    expect(stream.stats.tiles).toBe(bytes === 1 ? 96 : 2);
    expect(disposed.length).toBeGreaterThan(0);
    stream.dispose();
    expect(disposed.length).toBe(requested.length);
  }
});

test('unsupported satellite sources, server errors and missing archive entries fall back without retry loops', async () => {
  for (const source of [xyz, pm]) {
    const { stream, providers, visible } = fixture();
    const display = { ...view(), satellite: true };
    providers.satellite = source;
    let reads = 0;
    providers.xyz = async () => {
      reads++;
      return new Response(null, { status: 503 });
    };
    providers.openArchive = async () => ({
      getZxy: async () => {
        reads++;
        return undefined;
      },
    });
    expect(await settle(stream, display)).toBeFalse();
    expect(await settle(stream, display)).toBeFalse();
    expect(reads).toBe(visibleTiles(track, display).length);
    expect(visible.size).toBe(0);
    stream.dispose();
  }
});

test('real PMTiles v3 reader decodes the same local MVT road as XYZ without contacting a provider', async () => {
  const { PMTiles, zxyToTileId } = await import('pmtiles');
  const display = view(),
    tile = visibleTiles(track, display)[0];
  const varint = (n: number) => {
    const bytes = [];
    while (n >= 128) {
      bytes.push((n % 128) + 128);
      n = Math.floor(n / 128);
    }
    return [...bytes, n];
  };
  const field = (id: number, bytes: number[]) => [id * 8 + 2, ...varint(bytes.length), ...bytes];
  // MVT roads layer: one LineString from (0,0) to (32,32), extent 32.
  const feature = [24, 2, ...field(4, [9, 0, 0, 10, 64, 64])];
  const layer = [
    120,
    2,
    ...field(1, Array.from(new TextEncoder().encode('roads'))),
    ...field(2, feature),
    40,
    32,
  ];
  const mvt = new Uint8Array(field(3, layer));
  const directory = [1, ...varint(zxyToTileId(tile.z, tile.x, tile.y)), 1, ...varint(mvt.length), 1];
  const bytes = new Uint8Array(127 + directory.length + mvt.length);
  bytes.set(new TextEncoder().encode('PMTiles'));
  bytes[7] = 3;
  const header = new DataView(bytes.buffer);
  header.setUint32(8, 127, true);
  header.setUint32(16, directory.length, true);
  header.setUint32(56, 127 + directory.length, true);
  header.setUint32(64, mvt.length, true);
  bytes.set([1, 1, 1, 1, tile.z, tile.z], 96);
  bytes.set(directory, 127);
  bytes.set(mvt, 127 + directory.length);
  for (const vector of [xyz, pm]) {
    const paths: number[][][] = [];
    const stream = tileStream(
      track,
      () => {},
      (data, t) => {
        if (t.key === tile.key && 'streets' in data) paths.push(...data.streets);
        return { bytes: 16, show() {}, dispose() {} };
      },
      {
        vector,
        credit: 'Fixture',
        online: () => true,
        xyz: async () => new Response(mvt),
        openArchive: async () =>
          new PMTiles({
            getKey: () => pm,
            getBytes: async (start, length) => ({ data: bytes.slice(start, start + length).buffer }),
          }),
      },
    );
    expect(await settle(stream, display)).toBeTrue();
    expect(paths).toEqual([
      [
        [tile.x0, tile.z0],
        [tile.x1, tile.z1],
      ],
    ]);
    stream.dispose();
  }
});

test('credit local extracts, image licenses and a configured provider independently', () => {
  const data = {
    sources: [['Microsoft ML Buildings', 'ODbL-1.0'] as [string, string]],
    ortho: {
      source: 'County aerial',
      license: 'CC BY',
      bytes: 1,
      sha256: 'a'.repeat(64),
      x0: 0,
      x1: 1,
      z0: 0,
      z1: 1,
    },
  };
  expect(mapAttribution(data, true, true, ' Tiles Co ')).toEqual({
    summary: '© OpenStreetMap contributors · Overture Maps Foundation',
    sources: 'Microsoft ML Buildings (ODbL-1.0)',
    aerial: 'County aerial · CC BY',
    provider: 'Tiles Co',
  });
  expect(mapAttribution(data, false, false).summary).toContain('OpenFreeMap');
  expect(mapAttribution(data, false, false).aerial).toBeUndefined();
  expect(mapAttribution(null, false, true, 'Tiles Co').summary).toBe('Tiles Co');
});
