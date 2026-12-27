import {
  ACESFilmicToneMapping, BlendMode, Frustum, NormalBlending, Matrix4, NearestFilter, RGFormat,
  Sphere, SRGBColorSpace, UnsignedByteType, Vector2, Vector3,
  type Node, type NodeFrame, type Scene, type TextureNode, type WebGPURenderer,
} from 'three/webgpu';
import {
  Break, Fn, If, Loop, float, mix, renderOutput, rtt, screenSize, smoothstep,
  uniform, uniformArray, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import SSRNode from 'three/addons/tsl/display/SSRNode.js';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import DepthOfFieldNode from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import type { CarState } from '@stint/replay-core/types';
import { getCarMatrix } from '../cars/pose';
import { capabilitiesOf } from '../core/capabilities';
import { StintRenderPipeline } from '../core/pipeline';
import type { RaceCamera } from './camera';

export function exposureSeconds(speed: number, moving: boolean, aerial: boolean, film: boolean, cut: boolean) {
  return moving && !aerial && !cut ? Math.min(1, Math.max(0, (speed - 9) / 42)) / (film ? 120 : 112) : 0;
}

export function cameraCut(previous: number, time: number, previousId: string, id: string) {
  return !Number.isFinite(previous) || Math.abs(time - previous) > .25 || previousId !== id;
}

/** UnrealRenderer.swift's stintCinemaPrint operates on a display-referred, post-ACES image. */
export function stintCinemaPrintNode(image: TextureNode) {
  const center = uv(), luma = vec3(.2126, .7152, .0722);
  const q = center.mul(2).sub(1), rr = q.dot(q).mul(.5);
  let light: Node<'vec3'> = vec3(0);
  for (const x of [-6, 6]) {
    for (const y of [-6, 6]) {
      const tap = image.sample(center.add(vec2(x, y).div(screenSize))).rgb;
      light = light.add(tap.mul(smoothstep(.64, .99, tap.dot(luma))));
    }
  }
  const source = image.sample(center).rgb;
  const halation = light.mul(vec3(.027, .017, .009)).mul(source.oneMinus());
  const color = source.add(halation).mul(rr.mul(rr).mul(.128).oneMinus());
  const y = color.dot(luma);
  const toe = smoothstep(.035, .47, y).oneMinus();
  const shoulder = smoothstep(.59, 1, y);
  const tint = vec3(-.014, .005, .011).mul(toe).add(vec3(.012, .004, -.009).mul(shoulder));
  const saturation = float(1.065).sub(shoulder.mul(.16)).sub(toe.mul(.13));
  const c = mix(vec3(y), color, saturation).sub(.40).mul(1.082).add(.392);
  const print = c.add(vec3(.054, .052, .052).mul(y.max(0).mul(-7).exp())).add(tint)
    .sub(vec3(.052, .051, .050).mul(shoulder));
  return vec4(print.saturate(), 1);
}

// compileAsync(scene) does not visit the post-processing quads. Run each
// conditional pass once on the loading frame, before the replay clock starts.
// When hidden, use a tiny scratch target so a dry chase doesn't retain all
// the telephoto and reflection attachments at 1440p.
// r188 ships setSize on DepthOfFieldNode but omits it in the declaration.
const SizedDoF = DepthOfFieldNode as unknown as new (...args: ConstructorParameters<typeof DepthOfFieldNode>) =>
  DepthOfFieldNode & { setSize(width: number, height: number): void };

class Telephoto extends SizedDoF {
  enabled = false;
  private warmed = false;
  override setSize(width: number, height: number) {
    if (this.enabled) super.setSize(width, height);
    else super.setSize(32, 32);
  }
  override updateBefore(frame: NodeFrame) {
    if (this.warmed && !this.enabled) return;
    this.warmed = true;
    return super.updateBefore(frame);
  }
}

class Reflections extends SSRNode {
  enabled = false;
  private warmed = false;
  override setSize(width: number, height: number) {
    if (this.enabled) super.setSize(width, height);
    else super.setSize(32, 32); // ≥16 pixels at half scale for five mips
  }
  override updateBefore(frame: NodeFrame) {
    if (this.warmed && !this.enabled) return;
    this.warmed = true;
    return super.updateBefore(frame);
  }
}

export class Shutter {
  readonly focal = uniform(new Vector2());
  readonly streak = uniform(new Vector3());
  readonly pan = uniform(0);
  readonly count = uniform(0, 'int');
  readonly bodies = Array.from({ length: 24 }, () => new Matrix4());
  private readonly frustum = new Frustum();
  private readonly clip = new Matrix4();
  private readonly chassis = new Sphere(new Vector3(), 3.5);

  /** Reconstruct the point once per pixel. Store positive metric depth and a
   * chassis mask so ten extra taps never need to loop through the grid. */
  mask(viewZ: Node<'float'>) {
    const transforms = uniformArray<'mat4'>(this.bodies, 'mat4');
    return Fn(() => {
      const depth = viewZ.negate();
      const xy = uv().sub(.5).mul(vec2(1, -1)).mul(depth).div(this.focal);
      const eye = vec4(xy, viewZ, 1);
      const sharp = float(0).toVar();
      Loop({ start: 0, end: this.count, type: 'int' }, ({ i }) => {
        const p = transforms.element(i).mul(eye).xyz;
        If(p.x.abs().lessThan(1.065).and(p.z.abs().lessThan(2.92))
          .and(p.y.greaterThan(.002)).and(p.y.lessThan(1.25)), () => {
          sharp.assign(1);
          Break();
        });
      });
      return vec4(depth, sharp, 0, 1);
    })();
  }

  blur(image: TextureNode, mask: TextureNode) {
    return Fn(() => {
      const center = uv(), sample = mask.sample(center);
      const depth = sample.r;
      const motion = this.streak.xy.mul(this.focal).mul(vec2(-1, 1))
        .sub(center.sub(.5).mul(this.streak.z)).div(depth.max(.56)).add(vec2(this.pan, 0));
      const pixels = motion.mul(screenSize).length();
      const travel = motion.mul(float(32).div(pixels.max(.001)).min(1));
      const sum = image.sample(center).rgb.toVar();
      const weight = float(1).toVar();
      If(pixels.greaterThan(.8).and(sample.g.lessThan(.5)), () => {
        for (let i = -5; i <= 5; i++) {
          if (!i) continue;
          const point = center.add(travel.mul(i / 10));
          const other = mask.sample(point).level(float(0));
          const keep = other.r.sub(depth).abs().lessThan(depth.mul(.18).max(.28)).and(other.g.lessThan(.5));
          const factor = keep.select(1, 0);
          sum.addAssign(image.sample(point).level(float(0)).rgb.mul(factor));
          weight.addAssign(factor);
        }
      });
      return vec4(sum.div(weight), 1);
    })();
  }

  update(view: RaceCamera, car: CarState, cars: CarState[], exposure: number, range: number) {
    const { camera, lens } = view;
    const speed = (car.speedKPH ?? 0) / 3.6;
    const fx = camera.projectionMatrix.elements[0] / 2;
    this.focal.value.set(fx, camera.projectionMatrix.elements[5] / 2);
    const travel = this.streak.value;
    travel.copy(view.forward).transformDirection(camera.matrixWorldInverse).multiplyScalar(speed * exposure);
    this.pan.value = lens === 'trackside' ? -travel.x * fx / Math.max(3, range)
      : -(car.yawRate ?? 0) * fx * exposure;
    if (lens === 'trackside') travel.setScalar(0);
    this.count.value = 0;
    if (!exposure) return;
    getCarMatrix(car, this.bodies[0]).invert().multiply(camera.matrixWorld);
    this.count.value = 1;
    // Every retained matrix is evaluated for every pixel of the mask.
    // The 3.5 m sphere encloses the full chassis box at any bank or pitch.
    this.clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.clip, camera.coordinateSystem, camera.reversedDepth);
    for (const rival of cars) {
      if (this.count.value === this.bodies.length) break;
      if (!rival.visible || rival.driver.id === car.driver.id || Math.abs((rival.speedKPH ?? 0) / 3.6 - speed) > 4) continue;
      this.chassis.center.set(rival.x, rival.y, rival.z);
      if (!this.frustum.intersectsSphere(this.chassis)) continue;
      getCarMatrix(rival, this.bodies[this.count.value++]).invert().multiply(camera.matrixWorld);
    }
  }
}

/** One graph per venue session. Weather, camera and shutter changes only update uniforms. */
export class BroadcastLens {
  private readonly shutter = new Shutter();
  private readonly wet = uniform(0);
  private readonly focus = uniform(1);
  private readonly aperture = uniform(0);
  private readonly threshold = uniform(1.25);
  private readonly strength = uniform(.16);
  private readonly resources: Node[] = [];
  private core?: StintRenderPipeline;
  private temporal?: ReturnType<typeof traa>;
  private telephoto?: Telephoto;
  private reflections?: Reflections;
  private lastTime = NaN;
  private lastId = '';

  constructor(private quality: 'high' | 'auto' | 'low') {}

  private own<T extends Node>(node: T) {
    this.resources.push(node);
    return node;
  }

  // Screen-space passes never depth-test. Omitting a depth allocation on
  // each full-size intermediate saves over 70 MiB at 2560×1440.
  private intermediate(node: Node, resolutionScale = 1) {
    return this.own(rtt(node, null, null, { depthBuffer: false, resolutionScale }));
  }

  private build(renderer: WebGPURenderer, scene: Scene, view: RaceCamera) {
    const { camera } = view;
    const core = this.core = new StintRenderPipeline(renderer, scene, camera, this.quality !== 'low');
    const { scenePass: pass, pipeline, hasMRT } = core;
    const high = hasMRT && this.quality === 'high';
    const color = pass.getTextureNode('output');
    // Some WebGL2 implementations cannot render to any floating-point attachment.
    // Keep the same scene, camera and display transform with an LDR pass on those devices.
    if (!capabilitiesOf(renderer).floatTextures) {
      pass.renderTarget.texture.type = UnsignedByteType;
      return core;
    }
    let image: TextureNode = color;
    if (hasMRT) {
      const mrt = pass.getMRT();
      for (const key of ['normal', 'velocity', 'metalrough']) mrt?.setBlendMode(key, new BlendMode(NormalBlending));
      const normal = pass.getTextureNode('normal'), depth = pass.getTextureNode('depth');
      const surface = pass.getTextureNode('metalrough');
      const ambient = this.own(ao(depth, normal, camera));
      ambient.resolutionScale = high ? 1 : .5;
      ambient.radius.value = .72;
      ambient.samples.value = high ? 12 : 6;
      ambient.useTemporalFiltering = high;
      // r188 SSR samples the full texture at each hit. Passing a .rgb swizzle loses .sample().
      const reflection = this.reflections = this.own(new Reflections(color, depth, normal as Node as Node<'vec3'>, {
        camera, metalnessNode: surface.r, roughnessNode: surface.g, reflectNonMetals: true, binaryRefine: high,
      }));
      reflection.resolutionScale = high ? 1 : .5;
      // The dry first frame still binds SSR’s five-mip texture. Allocate at least 16 pixels.
      reflection.setSize(32, 32);
      reflection.quality.value = high ? .45 : .22;
      reflection.maxDistance.value = 38;
      const fresnel = surface.g.oneMinus().saturate().mul(surface.r.mul(.2).add(.38)).mul(this.wet);
      let lit = color.rgb.mul(ambient).add(reflection.rgb.mul(fresnel));
      if (high) {
        // A second, lower-resolution diffuse bounce uses the first bounce as its
        // source instead of feeding back the previous frame across camera cuts.
        const gi = this.own(ssgi(color, depth, normal, camera));
        gi.giIntensity.value = 1.05;
        gi.resolutionScale = .5;
        gi.sliceCount.value = 2;
        gi.stepCount.value = 8;
        const bounce = this.intermediate(vec4(gi.getGINode().rgb, 1), .5);
        const indirect = this.own(ssgi(bounce, depth, normal, camera));
        indirect.resolutionScale = .25;
        indirect.giIntensity.value = .7;
        lit = lit.add(bounce.rgb.add(indirect.getGINode().rgb.mul(.35)).mul(color.rgb.saturate()));
      }
      const beauty = this.intermediate(vec4(lit, 1));
      const viewZ = pass.getViewZNode();
      const mask = this.own(rtt(this.shutter.mask(viewZ), null, null, {
        minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false, format: RGFormat,
      }));
      const streaks = this.intermediate(this.shutter.blur(beauty, mask));
      const tele = this.telephoto = this.own(new Telephoto(streaks, viewZ, this.focus, this.focus.mul(.45).max(4), this.aperture));
      image = this.intermediate(this.aperture.greaterThan(0).select(tele as Node as Node<'vec4'>, streaks));
    }
    const glare = this.own(bloom(image, this.strength, .28, this.threshold));
    glare.setResolutionScale(hasMRT ? .5 : .25);
    const bloomImage = this.intermediate(vec4(image.rgb.add(glare.rgb), 1));
    const aa = high
      ? this.temporal = this.own(traa(bloomImage, pass.getTextureNode('depth'), pass.getTextureNode('velocity'), camera))
      : this.own(smaa(bloomImage));
    const print = this.intermediate(renderOutput(aa, ACESFilmicToneMapping, SRGBColorSpace, false));
    pipeline.outputColorTransform = false;
    pipeline.outputNode = stintCinemaPrintNode(print);
    return core;
  }

  async prepare(renderer: WebGPURenderer, scene: Scene, view: RaceCamera) {
    const graph = this.core ?? this.build(renderer, scene, view);
    await graph.scenePass.compileAsync(renderer);
  }

  render(renderer: WebGPURenderer, scene: Scene, view: RaceCamera, car: CarState, moving: boolean,
    night: number, wetness: number, time: number, cars: CarState[]) {
    const graph = this.core ?? this.build(renderer, scene, view);
    // RaceCamera's cut ID already includes the followed driver.
    const cut = cameraCut(this.lastTime, time, this.lastId, view.cutId);
    if (cut && this.temporal && Number.isFinite(this.lastTime)) {
      // TRAANode reseeds both targets from the current beauty pass after a size change.
      // r188 exposes setSize at runtime, but omits it in the declaration.
      (this.temporal as typeof this.temporal & { setSize(w: number, h: number): void }).setSize(1, 1);
    }
    this.lastTime = time;
    this.lastId = view.cutId;
    const { camera, lens } = view;
    const speed = (car.speedKPH ?? 0) / 3.6;
    const exposure = exposureSeconds(speed, moving && car.onCircuit !== false, lens === 'aerial', view.shot !== null, cut);
    const range = camera.position.distanceTo(view.pivot);
    if (graph.hasMRT) this.shutter.update(view, car, cars, exposure, range);
    this.focus.value = range;
    this.aperture.value = lens === 'trackside' ? Math.min(4, camera.projectionMatrix.elements[0] * .425) : 0;
    const { width, height } = renderer.domElement;
    this.wet.value = lens === 'aerial' || Math.max(width, height) < 32 ? 0 : Math.min(1, Math.max(0, wetness));
    if (this.reflections) this.reflections.enabled = this.wet.value > 0;
    if (this.telephoto) this.telephoto.enabled = this.aperture.value > 0;
    this.strength.value = .16 + .15 * night;
    this.threshold.value = 1.25 - .37 * night;
    graph.render();
  }

  dispose() {
    for (const resource of this.resources.reverse()) resource.dispose();
    this.resources.length = 0;
    this.core?.dispose();
    this.core = undefined;
    this.temporal = undefined;
    this.telephoto = undefined;
    this.reflections = undefined;
    this.lastTime = NaN;
    this.lastId = '';
  }
}
