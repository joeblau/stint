import {
  BackSide, BoxGeometry, Color, DataTexture, DirectionalLight, FogExp2, HemisphereLight,
  LinearFilter, LinearMipmapLinearFilter, MathUtils, Mesh, MeshBasicMaterial, PlaneGeometry,
  PMREMGenerator, RedFormat, RepeatWrapping, Scene, Vector2, Vector3,
  MeshBasicNodeMaterial, type WebGPURenderer, type Node,
} from 'three/webgpu';
import {
  atan, cameraProjectionMatrix, cameraViewMatrix, float, mat2, mix, positionGeometry, positionWorld, shadow as shadowNode,
  smoothstep, texture, uniform, varying, vec3, vec4,
} from 'three/tsl';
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
const fill = new Color('#d6e6ff'), floor = new Color('#aaa49e');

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

function skyMaterial(noise: DataTexture) {
  const u = {
    daylight: uniform(1), cover: uniform(0), haze: uniform(blue.clone()),
    lightDir: uniform(new Vector3()), drift: uniform(new Vector2()), warmth: uniform(0), capture: uniform(0),
  };
  const { daylight, cover, lightDir, drift, haze, warmth, capture } = u;
  const map = texture(noise);
  const material = new MeshBasicNodeMaterial({ side: BackSide, depthWrite: false, fog: false });
  const clip = cameraProjectionMatrix.mul(vec4(cameraViewMatrix.mul(vec4(positionGeometry, 0)).xyz, 1));
  material.vertexNode = vec4(clip.xy, clip.w, clip.w);
  const ray = varying(positionGeometry).normalize();
  const up = ray.y.saturate();
  const angle = ray.dot(lightDir).saturate();
  const glow = angle.pow(9), dust = angle.pow(65);
  const daylightTop = mix(vec3(.024, .160, .525), vec3(.26, .305, .37), cover);
  const zenith = mix(vec3(.0015, .003, .013), daylightTop, daylight);
  const light = mix(vec3(1, .94, .8), vec3(1.45, .52, .22), warmth);
  const horizon = haze.rgb.add(light.mul(daylight).mul(glow).mul(.15));
  const sky = mix(horizon, zenith, smoothstep(0, .98, up).pow(.27));
  const disk = smoothstep(.99976, .99989, angle);
  const direct = light.mul(daylight).mul(cover.oneMinus()).mul(glow.mul(.29).add(dust.mul(.55)).add(disk.mul(19)));

  // Wind and parallax are evaluated in world metres on an infinite cloud deck.
  const p = ray.xz.mul(float(.0085).div(up.add(.035))).add(drift);
  let q = p, density = map.sample(p).r.mul(.52);
  for (const gain of [.255, .14, .065, .02]) {
    q = mat2(1.55, 1.34, -1.34, 1.55).mul(q);
    density = density.add(map.sample(q).r.mul(gain));
  }
  const coverage = smoothstep(float(.56).sub(cover.mul(.56)), float(.79).sub(cover.mul(.43)), density);
  // Integrate three samples towards the sun. Light near the horizon traverses more cloud.
  const stride = lightDir.xz.mul(float(.0014).div(lightDir.y.max(.14)));
  let thickness = density.add(cover.mul(.16));
  for (const i of [1, 2, 3]) {
    thickness = thickness.add(map.sample(p.add(stride.mul(i))).r.sub(.5).mul(.09));
  }
  const silver = coverage.oneMinus().mul(dust).mul(cover.oneMinus());
  const top = mix(light.mul(silver.add(1.14)), vec3(.62, .65, .72), cover);
  const bottom = mix(vec3(.60, .69, .80), vec3(.215, .245, .29), cover);
  const billows = mix(vec3(.015, .019, .035), mix(top, bottom, smoothstep(.52, .89, thickness)), daylight);
  const deck = mix(sky.add(direct), billows, coverage.mul(smoothstep(.012, .115, up)));

  const band = smoothstep(.024, .074, ray.y.sub(.43).abs()).oneMinus();
  const panel = smoothstep(.72, .91, atan(ray.x, ray.z).mul(15).cos());
  const banks = vec3(5.3, 5.4, 5.7).mul(capture).mul(daylight.oneMinus()).mul(band).mul(panel);
  const ground = vec3(.075, .079, .09).mul(daylight.mul(.8).add(.2));
  material.outputNode = vec4(mix(deck.add(banks), ground, smoothstep(.01, .2, ray.y.negate())), 1);
  return { material, u };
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
  private readonly dome = skyMaterial(this.noise);
  private readonly sky = new Mesh(new BoxGeometry(2, 2, 2), this.dome.material);
  private readonly wide = new DirectionalLight();
  private readonly focus = uniform(new Vector3());
  private readonly cascades: Node[] = [];
  private readonly right = new Vector3();
  private readonly up = new Vector3();
  private readonly probe = new Scene();
  private generator?: PMREMGenerator;
  private readonly key = new DirectionalLight(0xffead0, 2.4);
  private readonly fill = new HemisphereLight(fill, floor, 1.2);
  private readonly fog = new FogExp2(blue, .0016);
  private readonly horizon = new Mesh(new PlaneGeometry(9_000, 9_000),
    new MeshBasicMaterial({ color: 0x536452 }));
  private readonly direction = new Vector3();
  private reflection?: ReturnType<PMREMGenerator['fromScene']>;
  private lastEnvironment: 'day' | 'dusk' | 'night' | 'cloud' | undefined;
  readonly wind = new Vector2();

  constructor(
    private scene: Scene, private renderer: WebGPURenderer, private circuit: Circuit,
    track: Track, private detailed: boolean, private startDate?: string,
  ) {
    this.sky.frustumCulled = false;
    this.sky.renderOrder = 1000;
    this.horizon.rotation.x = -Math.PI / 2;
    this.horizon.position.y = track.points.reduce((low, p) => Math.min(low, p.y), 0) - 12;
    this.scene.fog = this.fog;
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
      if (capabilitiesOf(renderer).floatTextures) {
        this.generator = new PMREMGenerator(renderer);
        this.probe.add(this.sky.clone());
      }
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
    const phi = degToRad(clamp(elevation, 16, 78));
    this.direction.set(Math.sin(azimuth) * Math.cos(phi), Math.sin(phi), -Math.cos(azimuth) * Math.cos(phi));
    this.fog.color.copy(blue).lerp(mist, warmth).lerp(gray, cover).lerp(nightSky, night);
    this.fog.density = .00127 + night * .00145 + cover * .0011 + rain * .002;
    if (view.lens === 'aerial') this.fog.density *= Math.min(.65, 105 / view.camera.position.distanceTo(view.pivot));

    const windSpeed = clamp(weather?.windSpeed ?? 2, 0, 40);
    const direction = degToRad(weather?.windDirection ?? 100);
    this.wind.set(-Math.sin(direction), Math.cos(direction)).multiplyScalar(windSpeed);
    const sky = this.dome.u;
    sky.haze.value.copy(this.fog.color);
    sky.daylight.value = daylight;
    sky.warmth.value = warmth;
    sky.cover.value = cover;
    const sunHeight = degToRad(elevation);
    sky.lightDir.value.set(Math.sin(azimuth) * Math.cos(sunHeight), Math.sin(sunHeight),
      -Math.cos(azimuth) * Math.cos(sunHeight));
    sky.drift.value.set(view.camera.position.x, view.camera.position.z)
      .addScaledVector(this.wind, reduced ? 0 : -time).multiplyScalar(.000012);

    this.fill.color.copy(fill).lerp(gray, cover).lerp(moon, night);
    this.fill.groundColor.copy(floor).lerp(moon, night * .7);
    this.fill.intensity = (1.20 + .86 * cover) * (1 - night) + .81 * night;
    this.key.color.copy(sun).lerp(sunset, warmth).lerp(fill, cover).lerp(moon, night);
    this.key.intensity = (2.55 - cover * 2.16 - warmth * .45) * daylight + .58 * night;
    this.wide.shadow.intensity = this.key.shadow.intensity = 1 - cover * .54 - night * .29;
    this.horizon.material.color.setHex(0x536452).multiplyScalar(1 - night * .88);
    // Quantize the focus point so hard edges do not crawl between shadow texels.
    this.focus.value.copy(view.pivot).addScaledVector(view.forward, 10);
    this.right.set(this.direction.z, 0, -this.direction.x).normalize();
    this.up.crossVectors(this.direction, this.right);
    this.focusShadow(this.key, 56 / 2048);
    if (this.detailed) this.focusShadow(this.wide, 220 / 1536);
    this.renderer.toneMappingExposure = 1.03 + night * .26 + (view.lens === 'onboard' ? night * .10 : 0);
    this.scene.environmentIntensity = .52 - night * .2;
    const environment = night > .75 ? 'night' : cover > .7 ? 'cloud' : night > .05 || warmth > .3 ? 'dusk' : 'day';
    if (this.detailed && environment !== this.lastEnvironment) {
      this.lastEnvironment = environment;
      this.bakeReflection();
    }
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
      this.dome.u.capture.value = 1;
      // Reuse the same cube across regime changes to keep material bindings stable.
      this.reflection = this.generator.fromScene(this.probe, 0, .1, 100, {
        size: 256, renderTarget: this.reflection,
      });
      this.scene.environment = this.reflection.texture;
    } finally {
      this.dome.u.capture.value = 0;
    }
  }

  dispose() {
    this.scene.environment = null;
    this.scene.fog = null;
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
