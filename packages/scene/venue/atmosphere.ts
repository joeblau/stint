import {
  BackSide, BoxGeometry, Color, DataTexture, DirectionalLight, HemisphereLight,
  HalfFloatType, LinearFilter, LinearMipmapLinearFilter, MathUtils, Mesh, MeshStandardMaterial, PlaneGeometry,
  PMREMGenerator, RedFormat, RepeatWrapping, Scene, Vector2, Vector3,
  NodeMaterial, type WebGPURenderer, type Node,
} from 'three/webgpu';
import {
  cameraPosition, equirectUV, texture, vec2, fog, cameraProjectionMatrix, cameraViewMatrix, mix, positionGeometry, positionWorld, shadow as shadowNode,
  smoothstep, uniform, varying, vec3, vec4,
} from 'three/tsl';
import { sky as scatteringSky } from 'three/addons/objects/SkyMesh.js';
import { environmentGain, incidentLight } from './photometry';
import { VenueReflection } from './reflection';
import { TileShadowNode } from 'three/addons/tsl/shadows/TileShadowNode.js';
import type { Circuit, Lighting, Track, WeatherOverride } from '@stint/replay-core/types';
import type { WeatherSample } from '@stint/replay-core/events';
import { capabilitiesOf } from '../core/capabilities';
import { solarAngles } from '@stint/replay-core/sun';
import type { RaceCamera } from './camera';

const { clamp, degToRad } = MathUtils;
const blue = new Color('#c6ddf1'), gray = new Color('#9fadbb');
const nightSky = new Color('#192236'), mist = new Color('#ecc7ae');
const sun = new Color('#fff1d8'), sunset = new Color('#ffb076'), moon = new Color('#b4c9f3');
const fill = new Color('#d6e6ff');

/** Tileable noise reused at several scales in the fragment shader. */
function clouds() {
  const data = new Uint8Array(256 * 256);
  let state = 0x5f3240b;
  for (let i = 0; i < data.length; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    data[i] = state >>> 24;
  }
  const noise = new DataTexture(data, 256, 256, RedFormat);
  noise.wrapS = noise.wrapT = RepeatWrapping;
  noise.generateMipmaps = true;
  noise.magFilter = LinearFilter;
  noise.minFilter = LinearMipmapLinearFilter;
  noise.needsUpdate = true;
  return noise;
}

export function cloudCover(override: WeatherOverride, rain: number, filmRemaining = 0) {
  const cover = override === 'overcast' ? .82 : override === 'lightRain' ? .88
    : override === 'heavyRain' ? 1 : override === 'clear' ? 0 : clamp(1.6 * rain, 0, 1);
  return rain === 0 && override === 'auto' ? MathUtils.lerp(cover, .22, clamp(filmRemaining, 0, 1)) : cover;
}

function skyMaterial() {
  const material = new NodeMaterial();
  material.side = BackSide;
  material.depthWrite = false;
  material.fog = false;
  const clip = cameraProjectionMatrix.mul(vec4(cameraViewMatrix.mul(vec4(positionGeometry, 0)).xyz, 1));
  material.vertexNode = vec4(clip.xy, clip.w, clip.w);
  const ray = varying(positionGeometry).normalize();
  const scattering = scatteringSky(ray);
  scattering.cloudSpeed.value = 0; // Weather on a paused replay is stable.
  const daylight = uniform(1);
  const neutral = new DataTexture(new Uint16Array(4), 1, 1, undefined, HalfFloatType);
  neutral.minFilter = neutral.magFilter = LinearFilter;
  neutral.wrapS = RepeatWrapping;
  neutral.needsUpdate = true;
  const amount = uniform(0);
  const coord = equirectUV(ray);
  // Align the photographed sun's azimuth. Remove its small disc from this
  // layer so the physical sun owns the highlight at the current elevation.
  const photoUV = vec2(coord.x.sub(equirectUV(scattering.sunPosition).x).add(614.5/1024).fract(), coord.y);
  const photo = texture(neutral, photoUV);
  const disc = photoUV.sub(vec2(614.5/1024, 1-139.5/512)).mul(vec2(2,1)).length();
  const sunMask = smoothstep(.006, .028, disc);
  const clearSky = mix(scattering.rgb.mul(.72), photo.rgb.min(vec3(12)), amount.mul(sunMask));
  const sky = mix(vec3(.006, .010, .023), clearSky, daylight);
  // The lower hemisphere contributes through the baked ground probes.
  material.outputNode = vec4(mix(sky, vec3(0), smoothstep(0, .14, ray.y.negate())), 1);
  return { material, scattering, daylight, neutral, photo, amount };
}

function configureShadow(light: DirectionalLight, span: number, size: number) {
  const shadow = light.shadow;
  shadow.mapSize.setScalar(size);
  Object.assign(shadow.camera, { left: -span, right: span, top: span, bottom: -span, near: 1, far: 310 });
  shadow.camera.updateProjectionMatrix();
  shadow.bias = -.00009;
  shadow.normalBias = .019;
  shadow.radius = 1.4;
}

export class Atmosphere {
  readonly noise = clouds();
  private readonly dome = skyMaterial();
  private readonly sky = new Mesh(new BoxGeometry(2, 2, 2), this.dome.material);
  private readonly wide = new DirectionalLight();
  private readonly focus = uniform(new Vector3());
  private readonly cascades: Node[] = [];
  private readonly right = new Vector3();
  private readonly up = new Vector3();
  private readonly probe = new Scene();
  private generator?: PMREMGenerator;
  readonly key = new DirectionalLight(0xffead0, 2.4);
  private readonly fill = new HemisphereLight(fill, 0x000000, 1);
  private readonly mistColor = uniform(blue.clone());
  private readonly extinction = uniform(.001);
  private readonly local: VenueReflection;
  workingScale = 1;
  irradiance = 1;
  private readonly horizon = new Mesh(new PlaneGeometry(9_000, 9_000),
    new MeshStandardMaterial({ color: 0x536452, roughness: .98 }));
  private readonly direction = new Vector3();
  private reflection?: ReturnType<PMREMGenerator['fromScene']>;
  private lastEnvironment = '';
  readonly wind = new Vector2();

  constructor(
    private scene: Scene, renderer: WebGPURenderer, private circuit: Circuit,
    track: Track, private detailed: boolean, private startDate?: string,
  ) {
    this.sky.frustumCulled = false;
    this.sky.renderOrder = 1000;
    this.horizon.rotation.x = -Math.PI / 2;
    this.horizon.position.y = track.points.reduce((low, p) => Math.min(low, p.y), 0) - 12;
    const ground = this.horizon.position.y + 12;
    const cameraHeight = cameraPosition.y.sub(ground).max(0);
    const surfaceHeight = positionWorld.y.sub(ground).max(0);
    // Integrate exponential density along the eye ray (Simpson quadrature).
    const densityAt = (height: Node<'float'>) => height.mul(-1 / 65).exp();
    const column = densityAt(cameraHeight).add(densityAt(surfaceHeight))
      .add(densityAt(cameraHeight.add(surfaceHeight).mul(.5)).mul(4)).div(6);
    const opacity = cameraPosition.sub(positionWorld).length().mul(column).mul(this.extinction).negate().exp().oneMinus();
    scene.fogNode = fog(this.mistColor, opacity);
    this.local = new VenueReflection(track.points[0]);
    if (capabilitiesOf(renderer).floatTextures) {
      this.generator = new PMREMGenerator(renderer);
      this.probe.add(this.sky.clone());
    }
    if (detailed) {
      this.key.castShadow = true;
      // A second shadow camera, never a second source of illumination.
      this.wide.visible = false;
      scene.add(this.wide, this.wide.target);
      // Keep the hero in one contiguous high-density map with no seam at its
      // center. The outer cascade splits scenery into four independently culled tiles.
      configureShadow(this.key, 28, 2048);
      configureShadow(this.wide, 110, 768);
      const near: Node = shadowNode(this.key);
      const mid: Node = new TileShadowNode(this.wide, { tilesX: 2, tilesY: 2 });
      this.cascades.push(near, mid);
      const transition = smoothstep(23, 27, positionWorld.sub(this.focus).length());
      this.key.shadow.shadowNode = mix(near as Node<'float'>, mid as Node<'float'>, transition);
    }
    scene.add(this.sky, this.horizon, this.key, this.key.target, this.fill);
  }

  update(
    view: RaceCamera, time: number, lighting: Lighting, daylight: number,
    weather: WeatherSample | null, override: WeatherOverride, reduced: boolean, filmEnd?: number,
  ) {
    const rain = clamp(weather?.rainfall ?? 0, 0, 1);
    const cover = cloudCover(override, rain, (filmEnd ?? time) - time);
    const night = 1 - daylight;
    const position = lighting === 'raceTime' ? solarAngles(this.circuit, time, this.startDate) : null;
    const azimuth = degToRad(position?.azimuth ?? 214);
    const elevation = position?.elevation ?? 54;
    const warmth = (1 - MathUtils.smoothstep(Math.abs(elevation - 3), 0, 15)) * (1 - cover);
    const phi = degToRad(daylight > .01 ? clamp(elevation, .1, 89.9) : 38);
    this.direction.set(Math.sin(azimuth) * Math.cos(phi), Math.sin(phi), -Math.cos(azimuth) * Math.cos(phi));
    this.mistColor.value.copy(blue).lerp(mist, warmth).lerp(gray, cover).lerp(nightSky, night);
    this.extinction.value = .00024 + .00032 * night + .00075 * cover + .0017 * rain;
    const windSpeed = clamp(weather?.windSpeed ?? 2, 0, 40);
    const windAngle = degToRad(weather?.windDirection ?? 100);
    this.wind.set(-Math.sin(windAngle), Math.cos(windAngle)).multiplyScalar(windSpeed);
    const { scattering } = this.dome;
    this.dome.daylight.value = daylight;
    this.dome.amount.value = this.dome.photo.value === this.dome.neutral ? 0 :
      .62 * daylight * (1-cover) * MathUtils.smoothstep(elevation, 5, 25);
    scattering.cloudCoverage.value = .12 + cover * .86;
    scattering.cloudDensity.value = .24 + cover * .6;
    scattering.mieCoefficient.value = .0035 + .006 * cover;
    const solarHeight = degToRad(elevation);
    scattering.sunPosition.value.set(Math.sin(azimuth) * Math.cos(solarHeight), Math.sin(solarHeight),
      -Math.cos(azimuth) * Math.cos(solarHeight));
    const { directLux, skyLux, workingScale } = incidentLight(daylight, elevation, cover);
    this.workingScale = workingScale;
    this.irradiance = (directLux * Math.max(0, this.direction.y) + skyLux) * workingScale;
    this.key.color.copy(sun).lerp(sunset, warmth).lerp(moon, night);
    this.key.intensity = directLux * workingScale;
    this.fill.color.copy(fill).lerp(gray, cover).lerp(moon, night);
    this.fill.groundColor.setRGB(0, 0, 0);
    this.fill.intensity = this.generator ? 0 : skyLux * workingScale;
    this.wide.shadow.intensity = this.key.shadow.intensity = 1;
    // Quantize the focus point so hard edges do not crawl between shadow texels.
    this.focus.value.copy(view.pivot).addScaledVector(view.forward, 10);
    this.right.set(this.direction.z, 0, -this.direction.x).normalize();
    this.up.crossVectors(this.direction, this.right);
    this.focusShadow(this.key, 56 / 2048);
    if (this.detailed) this.focusShadow(this.wide, 220 / 1536);
    this.scene.environmentIntensity = environmentGain(daylight, elevation, skyLux, workingScale);
    const environment = [Math.round(daylight * 6), Math.round(cover * 4),
      Math.round(elevation / 6), Math.round(azimuth * 180 / Math.PI / 10)].join('/');
    if (environment !== this.lastEnvironment) {
      this.bakeReflection();
      this.lastEnvironment = environment;
    }
    if (this.generator && this.reflection && this.detailed) {
      scattering.showSunDisc.value = false;
      try {
        this.local.update(this.scene, this.generator, this.reflection.texture, this.sky, this.key, environment);
      } finally {
        scattering.showSunDisc.value = true;
      }
    }
  }

  setEnvironment(image: DataTexture | undefined) {
    if (!image || this.dome.photo.value === image) return;
    this.dome.photo.value = image;
    this.lastEnvironment = '';
    this.local.invalidate();
  }

  setTerrain(group: Mesh['parent']) {
    if (group && this.detailed) this.local.setGeometry(group);
  }

  private focusShadow(light: DirectionalLight, texel: number) {
    const target = light.target.position;
    target.copy(this.focus.value);
    // Snap in light space. World-axis rounding still slides a diagonal shadow.
    const x = target.dot(this.right), y = target.dot(this.up);
    target.addScaledVector(this.right, Math.round(x / texel) * texel - x);
    target.addScaledVector(this.up, Math.round(y / texel) * texel - y);
    light.position.copy(target).addScaledVector(this.direction, 150);
  }

  /** Capture only the skydome, never the car itself. Refresh on a lighting
   * transition rather than generating six new views every frame. */
  private bakeReflection() {
    if (!this.generator) return;
    try {
      this.dome.scattering.showSunDisc.value = false;
      // Reuse the same cube across regime changes to keep material bindings stable.
      this.reflection = this.generator.fromScene(this.probe, 0, .1, 100, {
        size: this.detailed ? 256 : 64, renderTarget: this.reflection,
      });
      this.scene.environment = this.reflection.texture;
      this.local.setSky(this.scene, this.reflection.texture);
    } finally {
      this.dome.scattering.showSunDisc.value = true;
    }
  }

  dispose() {
    this.scene.environment = null;
    this.scene.fogNode = null;
    this.local.dispose(this.scene);
    this.dome.scattering.dispose();
    this.dome.neutral.dispose();
    this.generator?.dispose();
    this.probe.clear();
    this.reflection?.dispose();
    this.noise.dispose();
    this.sky.material.dispose();
    this.sky.geometry.dispose();
    this.horizon.material.dispose();
    this.horizon.geometry.dispose();
    this.cascades.forEach(node => node.dispose());
    this.scene.remove(this.wide, this.wide.target);
    this.wide.dispose();
    this.key.dispose();
    this.fill.dispose();
    this.scene.remove(this.sky, this.horizon, this.key, this.key.target, this.fill);
  }
}
