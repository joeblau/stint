import { dataUrl } from '@stint/replay-core/assets';
import type { Track } from '@stint/replay-core/types';
import type { Shape, View } from './camera';
import { mapSource } from './document';

export interface Aerial {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  source: string;
  license: string;
  bytes: number;
  sha256: string;
}

export const landKeys = ['blocks', 'parks', 'trees', 'water'] as const;
export const lineKeys = ['rivers', 'paths', 'streets', 'avenues', 'rail'] as const;
type Land = (typeof landKeys)[number];
type Line = (typeof lineKeys)[number];
type LocalPoint = [number, number];
export interface Atlas extends Record<Land, LocalPoint[][][]>, Record<Line, LocalPoint[][]> {
  buildings: { height: number; rings: LocalPoint[][] }[];
  sources: [string, string][];
  ortho?: Aerial;
}

interface Extract extends Record<Land, number[][][]>, Record<Line, number[][]> {
  id: string;
  version: number;
  origin: { latitude: number; longitude: number; latMetersPerDeg: number; lonMetersPerDeg: number };
  sources: Atlas['sources'];
  buildings: [number, ...number[][]][];
  ortho?: Aerial;
}

function unpack(values: number[], project: (x: number, z: number) => LocalPoint) {
  if (values.length % 2 || !values.every(Number.isFinite)) throw Error('Invalid atlas path');
  let x = 0,
    z = 0;
  const points: LocalPoint[] = [];
  for (let i = 0; i < values.length; i += 2) {
    x += values[i];
    z += values[i + 1];
    points.push(project(x / 10, z / 10));
  }
  return points;
}

export function decodeAtlas(track: Pick<Track, 'id' | 'origin'> & { rebase?: boolean }, data: Extract): Atlas {
  const { origin, rebase } = track;
  if (
    data.version !== 1 ||
    !Number.isFinite(data.origin?.latitude) ||
    !Number.isFinite(data.origin?.longitude) ||
    data.id !== track.id ||
    (!rebase && (Math.abs(data.origin.latitude - origin.lat) > 1e-6 ||
      Math.abs(data.origin.longitude - origin.lon) > 1e-6))
  ) {
    throw new Error('Map origin does not match this circuit');
  }
  let project = (x: number, z: number): LocalPoint => [x, z];
  let ortho = data.ortho;
  if (rebase) {
    const { latitude, longitude, latMetersPerDeg, lonMetersPerDeg } = data.origin;
    if (![latMetersPerDeg, lonMetersPerDeg, origin.latMetersPerDeg, origin.lonMetersPerDeg]
      .every(n => Number.isFinite(n) && n > 0)) throw Error('Invalid atlas scale');
    const dx = ((longitude - origin.lon + 540) % 360 - 180) * origin.lonMetersPerDeg;
    const dz = (origin.lat - latitude) * origin.latMetersPerDeg;
    const sx = origin.lonMetersPerDeg / lonMetersPerDeg;
    const sz = origin.latMetersPerDeg / latMetersPerDeg;
    project = (x, z) => [x * sx + dx, z * sz + dz];
    if (ortho) {
      const [x0, z0] = project(ortho.x0, ortho.z0);
      const [x1, z1] = project(ortho.x1, ortho.z1);
      ortho = { ...ortho, x0, z0, x1, z1 };
    }
  }
  const path = (values: number[]) => unpack(values, project);
  const atlas = {
    sources: data.sources,
    ortho,
    buildings: data.buildings.map(([height, ...rings]) => ({ height, rings: rings.map(path) })),
  } as Atlas;
  for (const key of lineKeys) atlas[key] = data[key].map(path);
  for (const key of landKeys) atlas[key] = data[key].map((rings) => rings.map(path));
  return atlas;
}

export async function loadAtlas(track: Track, signal: AbortSignal): Promise<Atlas | null> {
  const source = mapSource(track);
  if (!source) return null;
  const response = await fetch(dataUrl(`maps/${source.id}.json`), { signal });
  return response.ok ? decodeAtlas(source, await response.json()) : null;
}

// The surroundings are deliberately less saturated than the sector stripes and team colors.
export const day = {
  base: '#26333b',
  grid: '#46535b',
  blocks: '#303b44',
  parks: '#2a413e',
  trees: '#203a36',
  water: '#15344b',
  shore: '#40738a',
  rivers: '#1b4862',
  border: '#1d2a31',
  paths: '#415052',
  streets: '#465359',
  avenues: '#637077',
  rail: '#707780',
  buildings: '#43515b',
  roofs: '#515f67',
  shadow: '#19252e',
};
export const night: typeof day = {
  base: '#101a23',
  grid: '#2d3c49',
  blocks: '#19232c',
  parks: '#17292b',
  trees: '#132328',
  water: '#082138',
  shore: '#245270',
  rivers: '#123450',
  border: '#0a121a',
  paths: '#29323a',
  streets: '#303b44',
  avenues: '#46505a',
  rail: '#525b64',
  buildings: '#2c3843',
  roofs: '#33414e',
  shadow: '#080f17',
};
export const widths: Record<Line, [minPx: number, widthM: number]> = {
  paths: [0.5, 1.8],
  streets: [1.25, 5.1],
  avenues: [2, 9],
  rail: [1, 3.5],
  rivers: [1.5, 6],
};

export type MapDisplay = Shape & {
  view: View;
  satellite: boolean;
  daylight: number;
  pixelRatio: number;
  wetness: number;
};

export type MapCredits = Pick<Atlas, 'sources' | 'ortho'>;
export const tileCredit = process.env.NEXT_PUBLIC_STINT_TILE_CREDIT?.trim();
export function mapAttribution(
  atlas: MapCredits | null | undefined,
  venue: boolean,
  satellite: boolean,
  provider = tileCredit,
) {
  const credit = provider?.trim();
  const summary = atlas
    ? '© OpenStreetMap contributors · ' + (venue ? 'Overture Maps Foundation' : 'OpenFreeMap')
    : credit;
  const sources = atlas?.sources.map(([source, license]) => source + ' (' + license + ')').join(' · ');
  const aerial = satellite && atlas?.ortho ? atlas.ortho.source + ' · ' + atlas.ortho.license : undefined;
  return { summary, sources, aerial, provider: credit };
}
export async function verifiedImage(track: Track, bounds: Aerial, signal: AbortSignal) {
  const id = mapSource(track)?.id;
  if (!id) throw Error('No matching aerial imagery');
  const { sha256 } = await import('@stint/replay-core/hash');
  const response = await fetch(dataUrl('maps/' + id + '.jpg'), { signal });
  if (!response.ok) throw Error('Aerial unavailable');
  const data = await response.arrayBuffer();
  if (data.byteLength !== bounds.bytes || (await sha256(new Uint8Array(data))) !== bounds.sha256)
    throw Error('Aerial verification failed');
  signal.throwIfAborted();
  return new Blob([data], { type: 'image/jpeg' });
}
