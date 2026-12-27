import {
  BufferAttribute,
  DataTexture,
  DoubleSide,
  LinearFilter,
  MeshStandardNodeMaterial,
  MeshPhysicalNodeMaterial,
  type MeshStandardMaterial,
  type WebGPURenderer,
  type Node,
  RepeatWrapping,
  type BufferGeometry,
  SRGBColorSpace,
  Texture,
} from 'three/webgpu';
import {
  Fn, abs, cameraPosition, clamp, dot, exp, floor, fract, fwidth, length, materialColor,
  materialMetalness, materialRoughness, max, min, mix, normalMap, normalViewGeometry,
  positionGeometry, positionLocal, positionViewDirection, positionWorld, smoothstep, texture, uniform, uv, vec2, vec3,
  vec4, vertexColor,
} from 'three/tsl';
import { decodeKTX2 } from './ktx2';
import type { Track } from '@stint/replay-core/types';
import type { VenueMaps } from './schema';

export type LoadAsset = (path: string) => Promise<ArrayBuffer>;
type Slot = keyof VenueMaps;

/** Ribbon UV.x is lateral position. UV.y is distance in meters times .14.
 * Draw the rubber groove through the same canonical offsets used for playback. */
function makeLine(track: Track) {
  const width = 4096;
  const samples = new Uint8Array(width * 4);
  let j = 0;
  for (let i = 0; i < width; i++) {
    const station = (track.length * (i + 0.5)) / width;
    while (j + 1 < track.points.length && track.points[j + 1].s <= station) j++;
    const a = track.points[j],
      b = track.points[(j + 1) % track.points.length];
    const t = (station - a.s) / ((b.s || track.length) - a.s);
    const lane = (a.halfWidth + t * (b.halfWidth - a.halfWidth)) * 2;
    samples[4 * i] = Math.round(255 * (0.5 + (a.line + t * (b.line - a.line)) / lane));
    samples[4 * i + 1] = Math.round(255 * Math.min(1, lane / 32));
    samples[4 * i + 2] = Math.round(255 * Math.min(1, Math.max(0, (a.speed - b.speed) / 1.5)));
    samples[4 * i + 3] = 255;
  }
  const result = new DataTexture(samples, width, 1);
  result.wrapS = RepeatWrapping;
  result.minFilter = result.magFilter = LinearFilter;
  result.needsUpdate = true;
  return result;
}

function pixel(rgb: number[], srgb = false) {
  const image = new DataTexture(new Uint8Array([...rgb, 255]), 1, 1);
  // Three bakes a clamped textureLoad into WGSL for nearest-only DataTextures.
  // Keep a filtering sampler from the first draw so a streamed KTX2 can repeat
  // along the entire lap even when the material compiled before it arrived.
  image.minFilter = image.magFilter = LinearFilter;
  image.wrapS = image.wrapT = RepeatWrapping;
  if (srgb) image.colorSpace = SRGBColorSpace;
  image.needsUpdate = true;
  return image;
}

const stipple = Fn(([p]: [Node<'vec2'>]) => {
  const a = fract(p.xyx.mul(vec3(.1031, .103, .0973)));
  const b = a.add(dot(a, a.yzx.add(33.33)));
  return fract(b.x.add(b.y).mul(b.z));
});

const stintNoise = Fn(([p]: [Node<'vec2'>]) => {
  const i = floor(p), f = fract(p);
  const t = f.mul(f).mul(f.mul(-2).add(3));
  return mix(mix(stipple(i), stipple(i.add(vec2(1, 0))), t.x),
    mix(stipple(i.add(vec2(0, 1))), stipple(i.add(1)), t.x), t.y);
});

function asphaltSurface(line: Texture, scale: number, wet: Node<'float'>, wear: Node<'vec4'>) {
  const pos = positionWorld.xz, coord = uv();
  const profile = texture(line, vec2(coord.y.mul(scale), .5));
  const across = coord.x.sub(profile.r).mul(profile.g).mul(32);
  const rough = stintNoise(pos.mul(.32));
  const groove = exp(across.mul(across).mul(-.33)).mul(rough.mul(.28).add(.72));
  const width = fwidth(across).mul(.4).add(.09);
  const tread = smoothstep(width, width.add(.37), abs(abs(across).sub(.82))).oneMinus();
  const dust = smoothstep(.3, .5, abs(coord.x.sub(.5)));
  const damp = wet.mul(rough.mul(.4).add(.6));
  const grain = stipple(floor(pos.mul(99))).sub(.5);
  const detail = smoothstep(.012, .038, length(fwidth(pos))).oneMinus();
  const stains = rough.mul(.15).add(.91).add(detail.mul(grain).mul(.21));
  const rubber = groove.mul(.18).add(profile.b.mul(.15).add(.06).mul(tread));
  const tint = stains.mul(dust.mul(.15).add(1).sub(rubber).sub(damp.mul(.27)))
    .mul(wear.r.mul(-.13).add(wear.g.mul(.055)).add(wear.b.mul(-.09)).add(1));
  return { tint, damp, groove };
}

function shoulderSurface(wet: Node<'float'>) {
  const cover = uv().y, pos = positionWorld.xz;
  const grass = vec3(.105, .186, .052), paved = vec3(.136, .133, .129), gravel = vec3(.401, .322, .223);
  const bed = mix(mix(paved, gravel, smoothstep(0, .92, cover.negate())), grass, smoothstep(.1, .95, cover));
  const detail = smoothstep(.04, .2, length(fwidth(pos))).oneMinus();
  const grain = stipple(floor(pos.mul(32))).sub(.5);
  return bed.mul(stintNoise(pos.mul(.65)).mul(.36).add(.74).add(detail.mul(grain).mul(.32))).mul(wet.mul(-.21).add(1));
}

/** Integrate diamond wire area over the projected pixel footprint. */
function analyticalFence() {
  const m = uv().mul(vec2(4.546, 2.46));
  const q = vec2(m.x.add(m.y), m.x.sub(m.y)).mul(20);
  const fw = max(fwidth(q), vec2(.001));
  const a = q.sub(fw.mul(.5)), b = q.add(fw.mul(.5));
  const wire = floor(b).sub(floor(a)).mul(.076).add(min(fract(b), vec2(.076)))
    .sub(min(fract(a), vec2(.076))).div(fw);
  const mesh = wire.x.oneMinus().mul(wire.y.oneMinus()).oneMinus();
  const spacing = abs(fract(m.x.div(2.273).add(.5)).sub(.5)).mul(2.273);
  const post = smoothstep(.018, min(fwidth(m.x).mul(.3), .1).add(.036), spacing).oneMinus();
  const cable = smoothstep(.012, .026, min(abs(m.y.sub(.04)), abs(m.y.sub(2.42)))).oneMinus();
  return clamp(max(mesh, max(post, cable)), 0, 1);
}

function spectatorColor() {
  const mask = vertexColor();
  // World-space anchors keep garment colours deterministic across camera cuts.
  const seed = stipple(floor(positionWorld.xz.mul(.5)));
  const shirt = mix(vec3(.025, .096, .27), vec3(.8, .075, .012), smoothstep(.3, .49, seed));
  return mix(shirt, vec3(.82), smoothstep(.7, .86, seed)).mul(mask.r)
    .add(mix(vec3(.16, .067, .037), vec3(.84, .52, .32), seed).mul(mask.g)).add(mask.b);
}

interface TextureJob {
  slot: Slot;
  path: string;
  bindings: Set<ReturnType<typeof texture>>;
  masked: Set<MeshStandardNodeMaterial>;
  started?: boolean;
  texture?: Texture;
}

export class SurfaceLibrary {
  private readonly line;
  private readonly wet = uniform(0);
  private readonly night = uniform(0);
  private readonly time = uniform(0);
  private readonly textures = new Set<Texture>();
  private readonly materials = new Map<MeshStandardMaterial, MeshStandardNodeMaterial>();
  private readonly jobs = new Map<string, TextureJob>();
  private readonly flat = {
    asphalt: pixel([72, 73, 76], true),
    color: pixel([158, 158, 155], true),
    normalMap: pixel([127, 127, 255]),
    packed: pixel([255, 216, 0]),
    white: pixel([255, 255, 255], true),
    wearMap: pixel([0, 0, 0]),
  };
  private readonly scale;

  constructor(
    track: Track,
    private readonly low: boolean,
    private readonly anisotropy: number,
    private readonly renderer?: WebGPURenderer,
    private readonly basisPath?: string,
  ) {
    this.line = makeLine(track);
    this.scale = 1 / (.14 * track.length);
    this.textures.add(this.line);
    Object.values(this.flat).forEach(t => this.textures.add(t));
  }

  prepare(source: MeshStandardMaterial, geometry: BufferGeometry) {
    if (!geometry.hasAttribute('color')) {
      const white = new Uint8Array(geometry.getAttribute('position').count * 4).fill(255);
      geometry.setAttribute('color', new BufferAttribute(white, 4, true));
    }
    const existing = this.materials.get(source);
    if (existing) return existing;
    const name = source.name, maps = source.userData.maps as VenueMaps ?? {};
    const road = name === 'M_AsphaltMain' || name === 'M_AsphaltResurfaced';
    const water = name === 'M_Water' || name === 'M_PoolWater';
    const tree = /^M_(Broadleaf|Spruce|Fir)/.test(name);
    const paint = name === 'M_WhiteLine' || name === 'M_StartGrid' || name.endsWith('Paint');
    const m = road || water ? new MeshPhysicalNodeMaterial() : new MeshStandardNodeMaterial();
    this.materials.set(source, m);
    m.name = name;
    m.userData = source.userData;
    m.side = DoubleSide;
    m.vertexColors = name !== 'M_Spectator';
    m.color.copy(source.color);
    m.metalness = source.metalness;
    m.roughness = source.roughness;
    source.dispose();

    if (name === 'M_CatchFence') {
      m.transparent = true;
      m.forceSinglePass = true;
      m.depthWrite = false;
      m.color.setRGB(.18, .205, .22);
      m.metalness = .3;
      m.opacityNode = analyticalFence();
      return m;
    }
    if (tree || source.alphaTest > 0) {
      m.alphaTest = tree ? .53 : .38;
      m.alphaToCoverage = true;
      m.visible = !maps.map;
    }
    const bind = (slot: Slot, neutral: Texture, coords: Node<'vec2'> = uv()) => {
      const node = texture(neutral, coords);
      node.mergeable = false;
      const path = maps[slot];
      if (!path) return node;
      const key = slot + ':' + path;
      if (!this.jobs.has(key)) this.jobs.set(key, { slot, path, bindings: new Set(), masked: new Set() });
      const job = this.jobs.get(key)!;
      job.bindings.add(node);
      if (slot === 'map' && !m.visible) job.masked.add(m);
      if (job.texture) {
        node.value = job.texture;
        if (slot === 'map') m.visible = true;
      }
      return node;
    };

    const detail = !this.low || road || water;
    const swatch = !maps.map ? this.flat.white : road || name === 'M_PitLane' ? this.flat.asphalt : this.flat.color;
    const albedo = bind('map', swatch);
    const color = materialColor.mul(albedo.rgb);
    m.colorNode = vec4(tree ? min(color, vec3(.25, .37, .18)) : color, albedo.a);
    let roughness: Node<'float'> = materialRoughness;
    if (detail && maps.packed) {
      const packed = bind('packed', this.flat.packed);
      roughness = roughness.mul(packed.g);
      m.metalnessNode = materialMetalness.mul(packed.b);
    }
    if (detail && maps.normalMap && !water) {
      m.normalNode = normalMap(bind('normalMap', this.flat.normalMap).rgb, vec2(road ? .34 : .47));
    }
    if (road && m instanceof MeshPhysicalNodeMaterial) {
      const wear = bind('wearMap', this.flat.wearMap, vec2(uv().x, uv().y.mul(this.scale)));
      const surface = asphaltSurface(this.line, this.scale, this.wet, wear);
      m.colorNode = color.mul(surface.tint);
      roughness = clamp(roughness.sub(surface.groove.mul(.06)).sub(surface.damp.mul(.46)), .13, .91);
      m.clearcoatNode = smoothstep(.4, 1, surface.damp);
      m.clearcoatRoughness = .13;
    } else if (water && m instanceof MeshPhysicalNodeMaterial) {
      const primary = bind('normalMap', this.flat.normalMap, uv().add(vec2(.022,.013).mul(this.time)));
      const ripple = primary.sample(uv().mul(2.63).sub(vec2(.011,.029).mul(this.time)));
      const fresnel = clamp(dot(normalViewGeometry, positionViewDirection), 0, 1).oneMinus().pow(4);
      m.normalNode = normalMap(mix(primary.rgb, ripple.rgb, .36), vec2(.47));
      m.clearcoatNormalNode = m.normalNode;
      m.clearcoat = .86;
      m.clearcoatRoughness = .09;
      m.colorNode = mix(color.mul(.38).add(vec3(.003,.035,.047)), vec3(.17,.33,.4), fresnel);
      m.emissiveNode = vec3(.7,.43,.2).mul(this.night).mul(smoothstep(.61, .82, ripple.r)).mul(.13);
    } else if (name === 'M_Shoulder') {
      m.colorNode = shoulderSurface(this.wet);
      roughness = roughness.sub(this.wet.mul(.24));
    } else if (paint || name === 'M_PitLane') {
      if (paint) {
        m.polygonOffset = true;
        m.polygonOffsetFactor = m.polygonOffsetUnits = -1;
      }
      roughness = clamp(roughness.sub(this.wet.mul(.36)), .16, .91);
    } else if (name === 'M_Base') {
      // The native Tuft prototype is anchored at blade roots. Fade its tips
      // before the SL01 culler drops it to avoid a hard ring at 14 metres.
      const stagger = stipple(floor(positionLocal.xz.mul(3))).mul(1.4);
      const fade = smoothstep(stagger.add(9), stagger.add(12.5), length(positionLocal.xz.sub(cameraPosition.xz)));
      m.positionNode = positionLocal.sub(vec3(0, max(positionGeometry.y, 0).mul(fade), 0));
      m.color.setRGB(.098, .177, .047);
      m.emissiveNode = vec3(.036, .065, .017).mul(this.night.oneMinus());
    } else if (name === 'M_Spectator') {
      m.colorNode = spectatorColor();
    } else if (name === 'M_Fans') {
      m.opacityNode = smoothstep(this.low ? 55 : 107, this.low ? 58 : 110, length(positionWorld.sub(cameraPosition)));
    } else if (name === 'M_TunnelLight') {
      m.emissiveNode = vec3(1, .791, .479).mul(this.night.mul(2.3).add(1));
    } else if (['M_FloodlightLED', 'M_SphereLED', 'M_Lamp_1'].includes(name)) {
      m.emissiveNode = vec3(1, .91, .76).mul(this.night.mul(2.3).add(.05));
    } else if (name.startsWith('M_Facade_') && maps.map) {
      m.emissiveNode = vec3(1,.7,.4).mul(albedo.rgb).mul(this.night.mul(.23));
    }
    m.roughnessNode = roughness;
    return m;
  }

  async load(fetchAsset: LoadAsset, signal: AbortSignal, changed: () => void, warning: (error: unknown) => void) {
    if (!this.renderer || !this.basisPath || signal.aborted) return;
    const queue = [...this.jobs.values()].filter(job => !job.started)
      .sort((a, b) => Number(a.slot !== 'map') - Number(b.slot !== 'map'));
    for (const job of queue) job.started = true;
    const run = async () => {
      while (queue.length && !signal.aborted) {
        const job = queue.shift()!;
        try {
          const data = await fetchAsset(job.path);
          signal.throwIfAborted();
          const decoded = await decodeKTX2(this.renderer!, data, this.basisPath);
          if (signal.aborted) {
            decoded.dispose();
            return;
          }
          this.textures.add(decoded);
          decoded.name = job.path;
          decoded.flipY = false;
          decoded.wrapS = decoded.wrapT = RepeatWrapping;
          if (job.slot === 'map') decoded.colorSpace = SRGBColorSpace;
          decoded.anisotropy = this.anisotropy;
          decoded.needsUpdate = true;
          job.texture = decoded;
          for (const node of job.bindings) node.value = decoded;
          for (const m of job.masked) m.visible = true;
          changed();
        } catch (error) {
          if (!signal.aborted) warning(error);
        }
      }
    };
    await Promise.all(Array.from({ length: this.low ? 2 : 4 }, run));
  }

  update(time: number, wetness: number, night: number) {
    this.wet.value = wetness;
    this.night.value = night;
    this.time.value = time;
  }

  dispose() {
    for (const m of this.materials.values()) m.dispose();
    for (const t of this.textures) t.dispose();
    this.jobs.clear();
    this.materials.clear();
    this.textures.clear();
  }
}
