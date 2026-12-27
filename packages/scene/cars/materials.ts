import {
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  NodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  RepeatWrapping,
  type Texture,
  Vector2,
} from 'three/webgpu';
import {
  attribute,
  Discard,
  dot,
  float,
  Fn,
  fract,
  materialAO,
  materialRoughness,
  min,
  mix,
  screenCoordinate,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  vertexColor,
} from 'three/tsl';
import { atlasColumns, atlasRows } from './assets';

const stint = attribute('aStint', 'vec4');

// Opaque car panels keep depth writes. Dither only during gaps in the telemetry feed.
const coverage = Fn(() => {
  const noise = fract(fract(dot(screenCoordinate.xy, vec2(0.06711, 0.00584))).mul(52.982));
  Discard(stint.x.lessThan(0.999).and(noise.greaterThanEqual(stint.x)));
  return float(1);
});

export class FleetUniforms {
  readonly wetness = uniform(0);
  readonly night = uniform(0);
  readonly venue = uniform(0);
  readonly controlsOpacity = uniform(1);
  update(night: number, wetness: number, venue: boolean) {
    this.night.value = night;
    this.wetness.value = wetness;
    this.venue.value = Number(venue);
  }
}

export function createBodyPaintMaterial(atlas: Texture, packed?: Texture, u = new FleetUniforms()) {
  const options = {
    map: atlas,
    side: DoubleSide,
    metalnessMap: packed ?? null,
    roughnessMap: packed ?? null,
    metalness: packed ? 0.9 : 0.16,
    roughness: packed ? 1 : 0.39,
  };
  const paint = packed ? new MeshPhysicalNodeMaterial(options) : new MeshStandardNodeMaterial(options);
  const tile = uv().add(stint.yz).div(vec2(atlasColumns, atlasRows));
  const bakedAO = vertexColor().r;
  const albedo = texture(atlas, tile).rgb.mul(mix(vertexColor().rgb, vec3(1), u.venue));
  paint.aoNode = mix(1, bakedAO, u.venue).mul(packed ? materialAO : 1);
  paint.colorNode = albedo;
  paint.emissiveNode = albedo.mul(u.night.mul(.26).add(.11)).mul(u.venue.oneMinus());
  if (packed) paint.aoMap = packed;
  paint.opacityNode = coverage();
  if (paint instanceof MeshPhysicalNodeMaterial) {
    paint.clearcoatNode = u.wetness.mul(0.5).add(0.34);
    paint.clearcoatRoughnessNode = u.wetness.mul(-0.11).add(0.21);
  }
  return paint;
}

export function createTyreMaterial(map: Texture, packed?: Texture, normal?: Texture, u = new FleetUniforms()) {
  const rubber = new MeshStandardNodeMaterial({
    map,
    normalMap: normal ?? null,
    aoMap: packed ?? null,
    normalScale: new Vector2(0.46, 0.46),
    metalness: packed ? 1 : 0.09,
    roughness: packed ? 1 : 0.74,
    roughnessMap: packed ?? null,
    metalnessMap: packed ?? null,
  });
  const coord = vec2(uv().x, uv().y.add(stint.z.floor()).div(3));
  const tyre =
    packed || map.name.startsWith('tyre.')
      ? mix(texture(map, coord).rgb, texture(map, coord.add(vec2(0, 1 / 3))).rgb, fract(stint.z))
      : texture(map).rgb;
  const ink = smoothstep(0.005, 0.36, min(tyre.r, tyre.g).sub(tyre.b));
  const tint = stint.y
    .lessThan(1.5)
    .select(
      vec3(1, 0.015, 0.01),
      stint.y
        .lessThan(2.5)
        .select(vec3(0.94), stint.y.lessThan(3.5).select(vec3(0.02, 0.86, 0.12), vec3(0.035, 0.29, 1))),
    );
  rubber.colorNode = stint.y.greaterThan(0.5).select(mix(tyre, tint.mul(tyre.r), ink), tyre);
  rubber.roughnessNode = u.wetness.mul(-0.25).add(1).mul(materialRoughness);
  rubber.opacityNode = coverage();
  return rubber;
}

export function createRainLampMaterial(u = new FleetUniforms()) {
  const lamp = new MeshStandardNodeMaterial({ color: 0x380500, roughness: .26 });
  lamp.emissiveNode = vec3(1, 0.02, 0.004).mul(
    min(1, u.night.add(u.wetness.mul(3)))
      .mul(1.9)
      .add(0.72),
  );
  lamp.opacityNode = coverage();
  return lamp;
}

export function createSelectionRingMaterial(u: FleetUniforms) {
  const ring = new MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    emissive: 0xffffff,
    emissiveIntensity: 0.7,
    toneMapped: false,
  });
  ring.opacityNode = u.controlsOpacity.mul(stint.x);
  return ring;
}

export function createDriverTagMaterial(atlas: Texture, u: FleetUniforms) {
  const tags = new NodeMaterial();
  Object.assign(tags, {
    transparent: true,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
  });
  const label = texture(atlas, uv().add(stint.yz).div(vec2(atlasColumns, atlasRows)));
  tags.outputNode = vec4(label.rgb, label.a.mul(u.controlsOpacity).mul(stint.x));
  return tags;
}

/** Small linear 2×2 twill tile for the near-camera fairing on CAR1-only builds. */
export function carbonTwill() {
  const size = 128,
    bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const across = (Math.floor(x / 4) + Math.floor(y / 4)) % 4 < 2;
      const fiber = (((across ? x : y) % 4) + 0.5) / 4;
      const intensity = (across ? 148 : 88) + 82 * Math.sin(fiber * Math.PI);
      const i = 4 * (y * size + x);
      bytes[i] = bytes[i + 1] = bytes[i + 2] = intensity;
      bytes[i + 3] = 255;
    }
  }
  const map = new DataTexture(bytes, size, size);
  map.wrapS = map.wrapT = RepeatWrapping;
  map.minFilter = LinearMipmapLinearFilter;
  map.magFilter = LinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 4;
  map.needsUpdate = true;
  return map;
}

/** Grounded contact shadow visible even when shadow mapping is disabled. */
export function createContactShadowMaterial() {
  const w = 64,
    h = 128,
    pixels = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const x = Math.abs((((i % w) + 0.5) / w - 0.5) * 2.7);
    const z = (0.5 - (Math.floor(i / w) + 0.5) / h) * 6 - 0.24;
    const patch = (cx: number, cz: number, rx: number, rz: number) =>
      Math.max(0, 1 - Math.hypot((x - cx) / rx, (z - cz) / rz) ** 2) ** 2;
    const opacity =
      0.86 * patch(0, 0.2, 1.25, 2.8) +
      0.67 * patch(0, -1.33, 0.56, 1.74) +
      0.54 * patch(0, -2.52, 1.26, 0.54) +
      0.58 * patch(0, 1.78, 1.18, 0.8) +
      0.92 * patch(0.807, -1.691, 0.46, 0.46) +
      0.92 * patch(0.773, 1.714, 0.5, 0.54);
    pixels[i * 4 + 3] = Math.round(Math.min(0.95, opacity) * 255);
  }
  const map = new DataTexture(pixels, w, h);
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  const material = new MeshStandardNodeMaterial({
    map, color: 0x000000, roughness: 1,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: false,
  });
  material.opacityNode = stint.x.mul(0.85);
  return material;
}
