/** Run with Bun. Prefer the final film sets, then portable calibrated scenes,
 * then just the tracked survey when neither set is available. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { restoreBundle, raw, sha, write } from './archive';
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import type { VenueFile, VenueManifest, VenueMaps } from '../../../packages/scene/terrain/schema';
import { bakeIrradiance, bakePackedVenue } from './irradiance';
import { crowd } from './crowd';
import { sectors, splitLayer } from './sectors';
import { archiveDirectory, archiveSurveys } from './discover';
import { Source, type Part, pack } from './glb';
import { readLights, surveyParts, verifyContact } from './survey';

const root = resolve(import.meta.dir, '../../..');
const content = join(root, 'unreal/StintUE5/Content');
const assets = join(root, 'unreal/Assets');
const sets = join(root, 'build/season-film/sets');
const art = join(root, 'build/cinema/art');
const data = join(root, 'workers/public/data');
const spa = 'spafrancorchamps';
const scenery = (id: string, stem: string) =>
  join(content, 'StintLand', (id === spa ? 'SpaArdennes' : 'Film' + stem) + '.bin');
const aerials = (id: string) => id === spa
  ? [join(art, 'SpaOrtho.jpg')]
  : [4096, 2048].map(n => join(root, 'build/geospatial', id, 'ortho_' + n + '_v1.jpg'));
export const venues = ['FilmRoads', 'SpaSurvey']
  .flatMap(dir =>
    readdirSync(join(content, dir))
      .filter(f => f.endsWith('-track-manifest.json'))
      .map(f => f.split('-')[0]),
  )
  .sort();

export class Output {
  files = new Map<string, VenueFile>();
  constructor(
    readonly folder: string,
    readonly id: string,
  ) {}
  file(name: string, ext: string, bytes: Buffer, shared = false) {
    const sha256 = sha(bytes);
    const path = 'venues/' + (shared ? 'common' : this.id) + '/' + name + '-' + sha256.slice(0, 16) + '.' + ext;
    const target = join(this.folder, path);
    if (bytes.length > 20 * 1024 * 1024) throw Error('Oversized asset ' + path);
    if (!this.files.has(path)) {
      if (!existsSync(target) || sha(readFileSync(target)) !== sha256) write(target, raw(bytes));
      this.files.set(path, { path, bytes: bytes.byteLength, sha256 });
    }
    return path;
  }

  readonly textures = new Map<string, Buffer>();
  texture(bytes: Buffer, role = 'texture') {
    const key = role + '-' + sha(bytes);
    this.textures.set(key, bytes);
    return key;
  }

  async encode(parts: Part[], portable: boolean) {
    // Only the authoring path needs native image processing and Basis.
    const { encodeKTX2 } = await import('../ktx2');
    const { default: sharp } = await import('sharp');
    const converted = new Map<string, string>();
    for (const part of parts) {
      const maps = part.material.maps;
      if (!maps) continue;
      for (const slot of ['map', 'normalMap', 'packed', 'wearMap'] as const) {
        const source = maps[slot];
        if (!source || source.endsWith('.ktx2')) continue;
        const key = slot + ':' + source;
        if (!converted.has(key)) {
          const image = this.textures.get(source)!;
          const ortho = source.startsWith('ortho-');
          const max = portable ? (ortho ? 768 : 512) : (ortho || slot === 'wearMap' ? 2048 : 1024);
          const bytes = await encodeKTX2(image, slot === 'map', max);
          const role = ortho ? 'ortho' : slot === 'wearMap' ? 'wear' : 'texture';
          converted.set(key, this.file(role, 'ktx2', bytes, role === 'texture'));
          // Map view has a dedicated, portable JPEG underlay independent of 3D transcoding.
          if (ortho && portable) this.file('ortho', 'jpg', await sharp(image).resize(768).jpeg({ quality: 82 }).toBuffer());
        }
        maps[slot] = converted.get(key)!;
      }
    }
    this.textures.clear();
  }
}

function images(source: Source, target: Output, ortho?: string) {
  const paths = new Map<number, string | undefined>();
  function image(index?: number) {
    if (index === undefined) return;
    if (paths.has(index)) return paths.get(index);
    const tex = source.image(index);
    // The native source also embeds 4K normal maps. Its smaller shared maps
    // encode the same surface and are a better fit for the mobile texture budget.
    let path: string | undefined;
    if (tex.name.includes('_ortho_') && ortho) path = ortho;
    else if (tex.bytes.length > 1024 * 1024 && tex.name.endsWith('_nor_gl')) {
      const small = join(
        root,
        'build/textures',
        tex.name.includes('asphalt') ? 'asphalt_main_norm.jpg' : 'concrete_norm.jpg',
      );
      path = target.texture(existsSync(small) ? readFileSync(small) : tex.bytes);
    } else if (tex.bytes.length < 4 * 1024 * 1024) {
      path = target.texture(tex.bytes);
    }
    paths.set(index, path);
    return path;
  }
  return (m: Source['doc']['materials'][number]): VenueMaps => {
    const p = m.pbrMetallicRoughness;
    const map = image(p.baseColorTexture?.index);
    const normalMap = image(m.normalTexture?.index);
    const packed = image(p.metallicRoughnessTexture?.index);
    return { map, normalMap, packed };
  };
}

let sharedDetail: Source | undefined, sharedGround: Source | undefined;
type Groups = Record<string, number[][]>;
function instanceRows(bytes: Buffer, groups: Groups) {
  const chunks = [bytes];
  for (const name of ['Palm', 'Lamp', 'Floodlight']) {
    const rows = groups[name];
    if (!rows?.length) continue;
    const chunk = Buffer.alloc(20 + rows.length * 32);
    chunk.write(name);
    chunk.writeUInt32LE(rows.length, 16);
    rows.forEach(([x, y, z, angle, scale], i) => {
      const pose = [x, y, z, (angle * 180) / Math.PI, scale, scale, scale, 0];
      pose.forEach((n, j) => chunk.writeFloatLE(n, 20 + i * 32 + j * 4));
    });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map(raw));
}

async function worldParts(
  id: string,
  output: Output,
  survey: string,
  file: string,
  baseFile: string,
  aerial: string,
  manifest: { filmRoad?: { bridges: number } },
  inputs: Record<string, string>,
) {
  const stem = id[0].toUpperCase() + id.slice(1);
  const src = new Source(file),
    base = new Source(baseFile);
  const detail = (sharedDetail ??= new Source(join(art, 'VenueDetail.glb')));
  const ground = (sharedGround ??= new Source(join(art, 'Ground.glb')));
  const ortho = output.texture(readFileSync(aerial), 'ortho');
  const baseImages = images(base, output, ortho);
  const profile = join(assets, '_shared/textures/rubber', stem + 'Rubber');
  const revision = JSON.parse(readFileSync(profile + '.json', 'utf8'));
  if (revision.circuit !== id || revision.roadSHA256 !== inputs.road || revision.lineSHA256 !== inputs.line) {
    throw Error('Rebuild native rubber after changing the survey for ' + id);
  }
  const rubber = readFileSync(profile + '.png');
  inputs.rubber = sha(rubber);
  const { wearMask } = await import('./wear');
  const wearMap = output.texture(await wearMask(rubber), 'wear');
  const road: Part[] = [],
    surroundings: Part[] = [],
    stands: Part[] = [],
    city: Part[] = [],
    forest: Part[] = [];
  const declared = new Set(
    readFileSync(survey + 'Layers.txt', 'utf8')
      .trim()
      .split(/\r?\n/),
  );
  for (const name of src.meshes.keys()) {
    if (name === 'Land_' + stem || name === 'Shoulder_' + stem) {
      const part = src.parts(name, ground)[0];
      const land = name.startsWith('Land_');
      part.material = {
        name: land ? 'M_Land' : 'M_Shoulder',
        color: [1, 1, 1],
        roughness: 0.95,
        metalness: 0,
        maps: land ? { map: ortho } : {},
      };
      surroundings.push(part);
    } else if (name === 'Detail_' + stem) {
      stands.push(...src.parts(name, detail, images(detail, output)));
    } else {
      if (!declared.delete(name)) throw Error('Unmatched film mesh ' + name);
      const parts = src.parts(name, base, baseImages);
      if (name === 'Permanent_Track_PitLane') parts[0].material.name = 'M_PitLane';
      for (const part of parts) {
        if (/^M_Asphalt(Main|Resurfaced)$/.test(part.material.name)) part.material.maps!.wearMap = wearMap;
      }
      if (name === 'Temporary_Track_StartLights') {
        // The emissive circles are drawn at the calibrated signal coordinates.
        parts[0].colors = undefined;
        parts[0].material.color = [0.009, 0.011, 0.014];
      }
      if (name.startsWith('Permanent_Track_') || name.startsWith('Temporary_Track_Start')) road.push(...parts);
      else if (name.startsWith('Temporary_Track_') || name.startsWith('Permanent_Runoff_'))
        surroundings.push(...parts);
      else if (name.startsWith('Temporary_')) stands.push(...parts);
      else city.push(...parts);
    }
  }
  if (declared.size) throw Error('Missing film meshes ' + [...declared].join(', '));
  if (manifest.filmRoad?.bridges) {
    const trimFile = join(sets, 'Trim' + stem + '.glb');
    const trim = new Source(trimFile);
    inputs.trim = sha(readFileSync(trimFile));
    stands.push(...trim.parts('Trim' + stem, trim, images(trim, output)));
  }

  const batches = scenery(id, stem);
  const extras: Groups = existsSync(survey + 'Instances.json')
    ? JSON.parse(readFileSync(survey + 'Instances.json', 'utf8'))
    : {};
  const seats = readFileSync(join(content, 'StintLand', stem + 'Seats.bin'));
  const fans = new Source(join(art, 'Grandstand.glb'));
  inputs.seats = sha(seats);
  const data = Buffer.concat([instanceRows(readFileSync(batches), extras), ...crowd(seats)].map(raw));
  if (data.toString('utf8', 0, 4) !== 'SL01') throw Error('Invalid scenery file ' + batches);
  const forestMaps = images(ground, output);
  for (let i = 4; i < data.length; ) {
    const name = data.toString('utf8', i, i + 16).replace(/\0.*$/, '');
    const count = data.readUInt32LE(i + 16);
    i += 20 + 32 * count;
    if (i > data.length || !count || count > 100000) throw Error('Invalid instances ' + name);
    const prototypes = fans.meshes.has(name)
      ? fans.parts(name, fans)
      : ground.meshes.has(name)
      ? ground.parts(name, ground, forestMaps)
      : base.parts(name, base, name === 'Lamp' ? () => ({}) : baseImages);
    for (const part of prototypes) {
      part.prototype = name;
      forest.push(part);
    }
  }
  return {
    road,
    details: { surroundings, stands, city, forest },
    instances: forest.length ? output.file('instances', 'bin', data) : undefined,
    floodlights: (extras.Floodlight ?? []).map(([x, y, z, yaw, scale]) => [
      x - Math.sin(yaw) * 2.2 * scale,
      y + 20.85 * scale,
      z + Math.cos(yaw) * 2.2 * scale,
    ]),
  };
}

export interface BakeOptions {
  folder?: string;
  archiveRoot?: string;
  minimal?: boolean;
  strict?: boolean;
  portable?: boolean;
  /** Only the bundle authoring command modifies non-contact detail levels. */
  compact?: (
    output: Output,
    road: Part[],
    details: Record<string, Part[]>,
    instances?: string,
  ) => Promise<string | undefined>;
}

export async function buildVenue(id: string, options: BakeOptions = {}): Promise<VenueManifest> {
  const archiveRoot = options.archiveRoot ?? archiveDirectory;
  const archived = !venues.includes(id) && archiveSurveys(archiveRoot).includes(id);
  if (!archived && !venues.includes(id)) throw Error('Unknown 3D venue ' + id);
  const folder = options.folder || data;
  const output = new Output(folder, id);
  const environment = () => output.file('qwantani-afternoon', 'bin',
    readFileSync(join(import.meta.dir, 'environment/qwantani-afternoon.hdr')), true);
  const stem = id[0].toUpperCase() + id.slice(1);
  const dir = archived ? archiveRoot : join(content, id === spa ? 'SpaSurvey' : 'FilmRoads');
  const survey = join(dir, stem);
  const track = readFileSync(join(dir, id + '-track-manifest.json'));
  const native = JSON.parse(track.toString());
  const acoustics = readFileSync(join(root, 'apple/Stint/Resources/VenueAcoustics.json'));
  const road = readFileSync(survey + 'Road.bin'),
    bank = readFileSync(survey + 'Bank.bin');
  const contact = readFileSync(survey + 'Contact.bin'),
    signals = readFileSync(survey + 'Signals.bin');
  const pit = readFileSync(survey + 'Pit.bin'),
    lights = readLights(signals);
  const inputs: Record<string, string> = {
    acoustics: sha(acoustics),
    track: sha(track),
    road: sha(road),
    bank: sha(bank),
    pit: sha(pit),
    line: sha(readFileSync(survey + 'Line.bin')),
    contact: sha(contact),
    signals: sha(signals),
  };
  const lineInfo = archived && !existsSync(survey + 'Line.json') ?
    { roadSHA256: inputs.road, lineSHA256: inputs.line, bankSHA256: inputs.bank, street: false } :
    JSON.parse(readFileSync(survey + 'Line.json', 'utf8'));
  if (
    inputs.road !== lineInfo.roadSHA256 ||
    inputs.line !== lineInfo.lineSHA256 ||
    inputs.bank !== lineInfo.bankSHA256 ||
    native.circuitID !== id ||
    native.stationCount * 20 !== road.length ||
    native.stationCount * 12 !== bank.length ||
    native.stationCount * 20 !== readFileSync(survey + 'Line.bin').length ||
    pit.length <= 32 || pit.length % 16 !== 0
  ) {
    throw Error('Survey and racing line revision mismatch for ' + id);
  }
  const film = id === spa ? join(root, 'build/raidillon/live/Ardennes.glb') : join(sets, 'Film' + stem + '.glb');
  const base = join(assets, id, stem + 'Venue.glb');
  const required = [film, base, scenery(id, stem), survey + 'Layers.txt', join(art, 'VenueDetail.glb'), join(art, 'Ground.glb'),
    join(art, 'Grandstand.glb'), join(content, 'StintLand', stem + 'Seats.bin'), join(assets, '_shared/textures/rubber', stem + 'Rubber.png'),
    join(assets, '_shared/textures/rubber', stem + 'Rubber.json')];
  if (native.filmRoad?.bridges) required.push(join(sets, 'Trim' + stem + '.glb'));
  if (!archived && id !== spa) required.push(survey + 'Instances.json');
  // A partially restored authoring cache must not silently replace a complete
  // portable scene with an untextured land mesh or a missing instance batch.
  const local = !options.minimal && !options.portable;
  const aerial = local ? aerials(id).find(existsSync) : undefined;
  const full = aerial !== undefined && required.every(existsSync);
  if (options.strict && !full) {
    const missing = required.filter(file => !existsSync(file)).map(file => relative(root, file));
    if (!aerial) missing.push(aerials(id).map(file => relative(root, file)).join(' or '));
    throw Error('Missing film inputs for ' + id + ': ' + missing.join(', ') + '. Use --portable for a clean checkout.');
  }
  if (!options.minimal && !full) {
    const portable = restoreBundle(id, inputs, folder);
    if (portable) {
      if (!portable.irradiance || !portable.environment) {

        portable.inputs = { ...portable.inputs, portable: portable.revision };
        portable.irradiance ??= output.file('irradiance', 'bin',
          await bakePackedVenue([portable.road, ...portable.layers].map(path => join(folder, path))));
        portable.environment ??= environment();
        portable.files.push(...output.files.values());
        portable.revision = sha(JSON.stringify({ ...portable, revision: '' }));
        write(join(folder, 'venues', id, 'manifest.json'), JSON.stringify(portable));
      }
      return portable;
    }
    if (options.portable && !archived) throw Error('Portable venue bundle missing for ' + id);
  }
  await MeshoptEncoder.ready;
  let parts: Part[];
  let details: Record<string, Part[]> = {};
  let instances: string | undefined;
  let floodlights: number[][] = [];
  if (full) {
    inputs.film = sha(readFileSync(film));
    inputs.base = sha(readFileSync(base));
    if (inputs.base !== native.glbSHA256) throw Error('Base materials do not match the survey for ' + id);
    const set = await worldParts(id, output, survey, film, base, aerial, native, inputs);
    parts = set.road;
    details = set.details;
    instances = set.instances;
    floodlights = set.floodlights;
    if (options.compact) instances = await options.compact(output, parts, details, instances);
    await output.encode([...parts, ...Object.values(details).flat()], !!options.compact);
  } else {
    parts = surveyParts(contact, road, bank, lineInfo.street, native, pit, lights);
  }
  verifyContact(parts, contact);
  const first = output.file('road', 'glb', pack(parts));
  const sectorBounds: VenueManifest['sectorBounds'] = {};
  const layers = Object.entries(details).flatMap(([name, parts]) => {
    if (!parts.length) return [];
    return splitLayer(parts).map((chunk, i) => {
      const path = output.file(name + '-' + i, 'glb', pack(chunk));
      sectorBounds[path] = sectors(chunk);
      return path;
    });
  });
  const manifest: VenueManifest = {
    version: 2,
    tier: !full ? 'survey' : options.compact ? 'portable' : 'photoreal',
    acoustics: output.file('acoustics', 'json', acoustics, true),
    acousticsSHA256: inputs.acoustics,
    sectorBounds,
    environment: environment(),
    irradiance: output.file('irradiance', 'bin', bakeIrradiance([...parts, ...Object.values(details).flat()])),
    id,
    mode: !full ? 'survey' : options.compact ? 'portable' : 'film',
    revision: '',
    inputs,
    roadSHA256: inputs.road,
    lineSHA256: inputs.line,
    contactSHA256: inputs.contact,
    road: first,
    layers,
    instances,
    lights,
    floodlights,
    files: [...output.files.values()],
  };
  manifest.revision = sha(JSON.stringify(manifest));
  write(join(folder, 'venues', id, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outputAt = args.indexOf('--out');
  if (outputAt >= 0) {
    const path = args[outputAt + 1];
    if (!path || path.startsWith('--')) throw Error('Expected a directory after --out');
    args.splice(outputAt, 2, '--out=' + path);
  }
  const selected = args.filter(a => !a.startsWith('--'));
  const minimal = args.includes('--minimal'),
    strict = args.includes('--strict'),
    portable = args.includes('--portable');
  const out = args.find(a => a.startsWith('--out='));
  if (
    out === '--out=' ||
    [minimal, strict, portable].filter(Boolean).length > 1 ||
    args.some(a => a.startsWith('--') && !['--minimal', '--strict', '--portable', out].includes(a))
  ) {
    throw Error(
      'Usage: bun tools/web-export/venues/index.ts [--strict | --portable | --minimal] [--out=DATA_DIR] [circuit ...]',
    );
  }
  if (venues.length !== 23) throw Error('Expected all 23 canonical survey sets');
  for (const id of selected.length ? selected : [...venues, ...archiveSurveys()]) {
    const m = await buildVenue(id, { minimal, strict, portable, folder: out && resolve(out.slice(6)) });
    const size = m.files.reduce((n, f) => n + f.bytes, 0);
    console.log(
      id,
      m.mode,
      m.files.length + ' files',
      (size / 1048576).toFixed(2) + ' MiB',
      m.revision.slice(0, 12),
    );
  }
}
