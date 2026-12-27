import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { InstancedMesh, Mesh, PerspectiveCamera } from 'three';
import { loadTerrain } from '../../../packages/scene/terrain';
import { surfaceFor, verifyManifest, type VenueManifest } from '../../../packages/scene/terrain/schema';
import { buildCatalog } from '../catalog';
import { sha } from './archive';
import portableRevisions from './bundles/revisions.json';
import { buildVenue, venues } from './index';
import { readLights, verifyContact } from './survey';

const folder = mkdtempSync(join(tmpdir(), 'stint-venue-test-'));
const { tracks } = buildCatalog();
const monza = tracks.find(track => track.id === 'monza')!;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname.slice(1);
    if (!/^[a-zA-Z0-9/_-]+\.[a-z0-9]+$/.test(path)) return new Response(null, { status: 404 });
    const [mode, ...rest] = path.split('/');
    const file = Bun.file(join(folder, ...rest));
    if (mode === 'missing' && path.includes('/stands-')) return new Response(null, { status: 404 });
    if (mode === 'damaged' && path.includes('/road-')) {
      const bytes = await file.bytes();
      bytes[0] ^= 1;
      return new Response(bytes);
    }
    return new Response(file);
  },
});
const host = server.url.href;
afterAll(() => {
  server.stop(true);
  rmSync(folder, { recursive: true, force: true });
});

async function verifyRoundTrip(manifest: VenueManifest) {
  const { id } = manifest;
  const track = tracks.find(track => track.id === id)!;
  const files = verifyManifest(manifest, track);
  expect(manifest.version).toBe(2);
  expect(manifest.tier).toBe(manifest.mode === 'film' ? 'photoreal' : manifest.mode);
  expect(manifest.acousticsSHA256).toBe(sha(readFileSync(resolve(import.meta.dir, '../../../apple/Stint/Resources/VenueAcoustics.json'))));
  const compression = new Map<string, number>();
  for (const file of files.values()) {
    const bytes = readFileSync(join(folder, file.path));
    expect(bytes.length).toBe(file.bytes);
    expect(sha(bytes)).toBe(file.sha256);
    if (file.path.endsWith('.ktx2')) {
      expect(bytes.toString('hex', 0, 12)).toBe('ab4b5458203230bb0d0a1a0a');
      expect(bytes.readUInt32LE(20) % 4).toBe(0);
      expect(bytes.readUInt32LE(24) % 4).toBe(0);
      expect(bytes.readUInt32LE(40)).toBeGreaterThan(1);
      compression.set(file.path, bytes.readUInt32LE(44));
    }
  }
  const native = resolve(
    import.meta.dir,
    '../../../unreal/StintUE5/Content',
    id === 'spafrancorchamps' ? 'SpaSurvey' : 'FilmRoads',
    id[0].toUpperCase() + id.slice(1),
  );
  expect(manifest.lights).toEqual(readLights(readFileSync(native + 'Signals.bin')));
  const warnings: unknown[] = [];
  const progress: number[] = [];
  const layer = await loadTerrain(track, {
    baseUrl: host + 'test',
    onWarning: e => warnings.push(e),
    onProgress: p => progress.push(p),
  });
  try {
    const parts = [];
    for (const node of layer.group.children) {
      const { surface, layer: name } = node.userData;
      if (!(node instanceof Mesh) || surface === undefined) continue;
      expect(surface).toBe(surfaceFor(name));
      if (surface === 0 && manifest.mode !== 'survey') {
        const uv = node.geometry.attributes.uv.array;
        expect(uv).toBeInstanceOf(Float32Array);
        expect(uv.some((v: number, i: number) => i % 2 && !Number.isInteger(v * 1024))).toBeTrue();
        expect(compression.get(node.material.userData.maps.wearMap)).toBe(2);
      }
      parts.push({ name, positions: node.geometry.attributes.position.array, indices: node.geometry.index.array });
    }
    // This checks the bytes returned from the real meshopt decoder, including
    // triangle order, against every contact triangle used by the native app.
    verifyContact(parts, readFileSync(native + 'Contact.bin'));
    await layer.ready;
    if (id === 'yasmarina' && manifest.mode !== 'survey') expect(layer.tunnelLights?.length).toBeGreaterThan(5);
    expect(warnings).toEqual([]);
    expect(progress.at(-1)).toBe(1);
    const camera = new PerspectiveCamera();
    const p = track.points[0];
    camera.position.set(p.x, p.y + 2, p.z);
    layer.update({ camera, time: 3, wetness: 1, night: 1, lights: 5 });
    for (const mesh of layer.group.children) {
      if (!(mesh instanceof Mesh)) continue;
      for (const [slot, path] of Object.entries(mesh.material.userData.maps || {})) {
        expect(compression.get(String(path))).toBe(slot === 'map' ? 1 : 2);
        expect(files.has(String(path))).toBeTrue();
      }
      if (mesh instanceof InstancedMesh) expect(mesh.instanceMatrix.array.every(Number.isFinite)).toBeTrue();
    }
  } finally {
    layer.dispose();
    layer.dispose();
    expect(layer.group.children).toHaveLength(0);
  }
}

// Both round trips bake irradiance and load every mesh for all 23 circuits.
test('all portable circuits load through Three.js with native contact and signal parity', async () => {
  expect(venues).toHaveLength(23);
  expect(Object.keys(portableRevisions).sort()).toEqual(venues);
  const revisions = new Map(Object.entries(portableRevisions));
  for (const id of venues) {
    const manifest = await buildVenue(id, { folder, portable: true });
    expect(manifest.mode).toBe('portable');
    // Each composite revision locks all survey inputs and all exported file digests, including KTX2.
    expect(manifest.inputs.portable ?? manifest.revision).toBe(revisions.get(id)!);
    expect(manifest.layers.length).toBeGreaterThan(2);
    expect(manifest.files.every(f => f.path.startsWith('venues/'))).toBeTrue();
    await verifyRoundTrip(manifest);
  }
}, 240_000);

test.if(process.env.STINT_VERIFY_FILM === '1')(
  'all full-detail film GLBs round trip losslessly',
  async () => {
    for (const id of venues) await verifyRoundTrip(await buildVenue(id, { folder, strict: true }));
  },
  240_000,
);

test('the survey-only fallback is deterministic and matches Spa contact triangles', async () => {
  const manifest = await buildVenue('spafrancorchamps', { folder, minimal: true });
  expect(manifest.mode).toBe('survey');
  expect(manifest.files.length).toBe(4);
  expect(manifest.irradiance).toBeDefined();
  await verifyRoundTrip(manifest);
  const next = await buildVenue('spafrancorchamps', { folder, minimal: true });
  expect(next.revision).toBe(manifest.revision);
}, 30_000);

test('venue validation refuses stale surveys, bad paths, duplicate layers, and corrupt downloads', async () => {
  const m = await buildVenue('monza', { folder, portable: true });
  expect(() => verifyManifest({ ...m, roadSHA256: 'f'.repeat(64) }, monza)).toThrow('different revisions');
  expect(() => verifyManifest({ ...m, lineSHA256: 'f'.repeat(64) }, monza)).toThrow('different revisions');
  expect(() => verifyManifest({ ...m, acousticsSHA256: 'f'.repeat(64) }, monza)).toThrow('Reload');
  expect(() => verifyManifest({ ...m, lights: m.lights.slice(1) }, monza)).toThrow('Reload');
  expect(() => verifyManifest({ ...m, revision: '0'.repeat(64) }, monza)).toThrow('Reload');
  const extra = { ...m.files[0], path: 'venues/monza/../test.glb' };
  expect(() => verifyManifest({ ...m, files: [...m.files, extra] }, monza)).toThrow('Invalid asset');
  expect(() => verifyManifest({ ...m, layers: [...m.layers, m.road] }, monza)).toThrow('Missing venue layer');
  await expect(loadTerrain(monza, { baseUrl: host + 'damaged' })).rejects.toThrow('Damaged asset');
}, 30_000);

test('optional layer failure keeps the road available and abort releases all geometry', async () => {
  await buildVenue('monza', { folder, portable: true });
  const warnings: unknown[] = [];
  const controller = new AbortController();
  const terrain = await loadTerrain(monza, {
    baseUrl: host + 'missing',
    signal: controller.signal,
    onWarning: e => warnings.push(e),
  });
  await terrain.ready;
  expect(warnings).toHaveLength(1);
  expect(terrain.group.children.some(c => c.userData.surface === 0)).toBeTrue();
  controller.abort();
  expect(terrain.group.children).toHaveLength(0);
  await expect(loadTerrain(monza, { baseUrl: host + 'test', signal: controller.signal })).rejects.toThrow();
}, 30_000);
