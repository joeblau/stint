import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { buildCatalog } from '../../../../tools/web-export/catalog';
import { toGeo } from '@stint/replay-core/road';
import { decodeSurface, mapSource, resolveCircuitID, SurfaceError } from '../document';
import { preloadAtlas, preloadSurface } from '../preload';
import { simplify, tierFor, compileSurface } from '../surface-compiler';
import { compileAtlas, Batch } from '../mesh';
import { decodeAtlas } from '../atlas';
import { visibleTiles } from '../tiles';
import { fitTrack } from '../camera';

const { tracks } = buildCatalog();
const track = tracks.find((t) => t.id === 'miami')!;
const survey = (id: string) =>
  JSON.parse(
    readFileSync(
      resolve(import.meta.dir, '../../../../apple/Stint/Resources/' + id + '.surface.geojson'),
      'utf8',
    ),
  );

test('all 40 circuit surveys validate and resolve by geographic centroid', () => {
  expect(tracks.length).toBe(40);
  for (const t of tracks) {
    const document = decodeSurface(survey(t.id));
    expect(document.polygons.length).toBeGreaterThan(0);
    expect(document.lines.length).toBeGreaterThan(0);
    const points = t.points.map((p) => toGeo(t, p.x, p.z));
    expect(resolveCircuitID(undefined, points)).toBe(t.id);
    expect(mapSource({ ...t, id: 'custom', geographicOutline: undefined })?.id).toBe(t.id);
    expect(mapSource({ ...t, id: 'unknown' })?.id).toBe(t.id);
  }
  expect(resolveCircuitID(null, [[0, 0]])).toBeNull();
  expect(resolveCircuitID('monza', [])).toBe('monza');
});

test('unmatched routes skip survey and atlas requests and keep the centerline fallback', async () => {
  const unknown = { ...track, id: 'missing', geographicOutline: [[0, 0] as [number, number]] };
  expect(mapSource(unknown)).toBeNull();
  expect(await preloadSurface(unknown)).toBeNull();
  expect(await preloadAtlas(unknown)).toBeNull();
});

test('a matched custom route aligns buildings and imagery to the replay origin', () => {
  const source = readFileSync(resolve(import.meta.dir, '../atlas/' + track.id + '.json.gz'));
  const wire = JSON.parse(gunzipSync(new Uint8Array(source)).toString('utf8'));
  // The web exporter attaches calibrated imagery to the extract at build time.
  wire.ortho = { x0: -1200, x1: 1200, z0: -2000, z1: 2000 };
  const original = decodeAtlas(track, wire);
  const origin = { ...track.origin };
  origin.lat += 210 / origin.latMetersPerDeg;
  origin.lon -= 170 / origin.lonMetersPerDeg;
  const matched = mapSource({ ...track, id: 'custom', origin })!;
  expect(matched.id).toBe(track.id);
  const moved = decodeAtlas(matched, wire);
  expect(moved.ortho!.x0).toBeCloseTo(original.ortho!.x0 + 170, 4);
  expect(moved.ortho!.z1).toBeCloseTo(original.ortho!.z1 + 210, 4);
  const [x, z] = original.buildings[0].rings[0][0];
  expect(moved.buildings[0].rings[0][0][0]).toBeCloseTo(x + 170, 4);
  expect(moved.buildings[0].rings[0][0][1]).toBeCloseTo(z + 210, 4);
  expect(() => decodeAtlas({ ...track, origin }, wire)).toThrow('Map origin');
});

test('reject malformed geometry, FIA styling, confidence and missing reviews', () => {
  const json = survey(track.id);
  const feature = (kind: string) =>
    json.features.find((f: { properties: { kind: string } }) => f.properties.kind === kind);
  const road = feature('road_surface'),
    edge = feature('sector_edge'),
    kerb = feature('kerb');
  const invalid = (f: typeof road) =>
    expect(() => decodeSurface({ type: 'FeatureCollection', features: [f] })).toThrow(SurfaceError);
  invalid({
    ...road,
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [0, 1],
          [1, 1],
          [0, 2],
        ],
      ],
    },
  });
  invalid({
    ...edge,
    geometry: {
      type: 'LineString',
      coordinates: [
        [true, 0],
        [0, 1],
      ],
    },
  });
  for (const patch of [
    { color: '#FFFFFF' },
    { timingSource: 'http://invalid' },
    { strokePixels: 9 },
    { weak: 0 },
  ])
    invalid({ ...edge, properties: { ...edge.properties, ...patch } });
  invalid({ ...kerb, properties: { ...kerb.properties, confidence: 0.31 } });
  json.metadata.kerbReview.curbs.push({ id: 'extra' });
  expect(() => decodeSurface(json)).toThrow(SurfaceError);
});

test('the Miami compiler builds four LODs, cuts holes, splits edges and preserves kerb phases', () => {
  const layers = compileSurface(track, survey(track.id));
  for (const layer of Object.values(layers)) {
    expect(layer.asphalt.index.length).toBeGreaterThan(0);
    expect(layer.edges.chunks.every((c) => c.count <= 48 * 6)).toBe(true);
    for (const c of layer.kerbs.chunks) expect(layer.kerbs.axis![layer.kerbs.index[c.first] * 4 + 3]).toBe(0);
  }
  expect(layers.coarse.edges.position.length).toBeLessThan(layers.full.edges.position.length);
  const batch = new Batch();
  batch.polygon(
    [
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
        [0, 0],
      ],
      [
        [1, 1],
        [3, 1],
        [3, 3],
        [1, 3],
        [1, 1],
      ],
    ],
    'blocks',
  );
  const { position: p, index: id } = batch.finish();
  let area = 0;
  for (let i = 0; i < id.length; i += 3) {
    const a = 3 * id[i],
      b = 3 * id[i + 1],
      c = 3 * id[i + 2];
    area += Math.abs((p[b] - p[a]) * (p[c + 2] - p[a + 2]) - (p[c] - p[a]) * (p[b + 2] - p[a + 2])) / 2;
  }
  expect(area).toBe(12);
  expect(
    simplify(
      [
        [0, 0],
        [1, 1],
        [0, 1],
        [0, 0],
      ],
      40,
    ),
  ).toHaveLength(4);
  expect([0.08, 0.081, 0.35, 0.351, 1.8, 1.81].map((m) => tierFor(1 / m, 1))).toEqual([
    'full',
    'fine',
    'fine',
    'medium',
    'medium',
    'coarse',
  ]);
});

test('all shipped atlas layers triangulate, including extruded walls with a 110 m ceiling', () => {
  for (const t of tracks) {
    const source = readFileSync(resolve(import.meta.dir, '../atlas/' + t.id + '.json.gz'));
    const wire = JSON.parse(gunzipSync(new Uint8Array(source)).toString('utf8'));
    const data = decodeAtlas(t, wire);
    const mesh = compileAtlas(data);
    expect(mesh.strokes.index.length).toBeGreaterThan(0);
    expect(mesh.buildings.position.every((v, i) => Number.isFinite(v) && (i % 3 !== 1 || v <= 110))).toBe(
      true,
    );
    expect(() => decodeAtlas(t, { ...wire, origin: {} })).toThrow();
  }
});

test('XYZ selection suppresses local interiors, respects zoom and keeps the target covered', () => {
  const screen = { width: 1440, height: 900 };
  const view = fitTrack(track, screen, 48);
  for (const ppm of [0.001, 0.5, 10, 35]) {
    const d = { ...screen, view: { ...view, ppm }, daylight: 1, wetness: 0, satellite: false, pixelRatio: 2 };
    const tiles = visibleTiles(track, d);
    expect(tiles.length).toBeLessThanOrEqual(96);
    expect(tiles.every((t) => t.z >= 7 && t.z <= 18)).toBe(true);
    expect(tiles.some((t) => t.x0 <= view.x && t.x1 >= view.x && t.z0 <= view.z && t.z1 >= view.z)).toBe(
      true,
    );
    if (ppm >= 10)
      expect(visibleTiles(track, d, { x0: -2000, x1: 2000, z0: -2000, z1: 2000 })).toHaveLength(0);
  }
});
