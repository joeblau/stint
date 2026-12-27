import {
  Box3,
  DirectionalLight,
  InstancedMesh,
  Mesh,
  Scene,
  Vector3,
  type Node,
  type Object3D,
  type PMREMGenerator,
  type Texture,
} from 'three/webgpu';
import { attribute, float, Fn, mix, pmremTexture, positionWorld, smoothstep, uniform, vec3 } from 'three/tsl';

// Moving car instances can pass under the baked surface. Their fourth instance
// channel carries the fraction of outdoor radiance visible at the chassis.
const skyVisibility = Fn((builder) =>
  builder.geometry?.hasAttribute('aStint') ? attribute('aStint', 'vec4').w : float(1),
);

/** A static pit/grid capture includes nearby barriers and stands in glossy bodywork.
 * The global sky remains visible beyond the box and on reflection misses. */
export class VenueReflection {
  private readonly center = uniform(new Vector3());
  private readonly extent = new Vector3(64, 18, 64);
  private readonly capture = new Scene();
  private readonly key = new DirectionalLight();
  private target?: ReturnType<PMREMGenerator['fromScene']>;
  private revision?: string;
  private ready = false;
  private localInstalled = false;

  constructor(point: { x: number; y: number; z: number }) {
    this.center.value.set(point.x, point.y + 4, point.z);
  }

  invalidate() {
    this.revision = undefined;
  }

  setGeometry(group: Object3D) {
    const region = new Box3().setFromCenterAndSize(this.center.value, this.extent.clone().multiplyScalar(4));
    for (const mesh of group.children) {
      if (!(mesh instanceof Mesh) || mesh instanceof InstancedMesh || !mesh.visible) continue;
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox?.intersectsBox(region)) this.capture.add(mesh.clone(false));
    }
    this.ready = true;
  }

  update(
    scene: Scene,
    generator: PMREMGenerator,
    sky: Texture,
    dome: Mesh,
    light: DirectionalLight,
    revision: string,
  ) {
    if (!this.ready || this.revision === revision) return;
    if (!this.target) this.capture.add(dome.clone(), this.key, this.key.target);
    this.key.position.subVectors(light.position, light.target.position);
    this.key.color.copy(light.color);
    // The consuming material scales both probes by environmentIntensity. Capture
    // local geometry in the same radiance units as the unscaled sky.
    this.key.intensity = light.intensity / Math.max(0.001, scene.environmentIntensity);
    this.capture.environment = sky;
    this.capture.environmentIntensity = 1;
    this.target = generator.fromScene(this.capture, 0, 0.15, 180, {
      size: 128,
      position: this.center.value,
      renderTarget: this.target,
    });
    this.revision = revision;
    if (this.localInstalled) return;
    this.localInstalled = true;
    const global = pmremTexture(sky);
    const local = pmremTexture(this.target.texture);
    const extent = vec3(this.extent);
    scene.environmentNode = Fn((builder) => {
      const { getUV, getTextureLevel } = builder.context as {
        getUV(): Node<'vec3'>;
        getTextureLevel(): Node<'float'>;
      };
      const ray = getUV(),
        level = getTextureLevel();
      const offset = positionWorld.sub(this.center);
      const boundary = ray.greaterThanEqual(0).select(extent, extent.negate());
      const safeRay = ray.greaterThanEqual(0).select(ray.max(0.0001), ray.min(-0.0001));
      const hit = boundary.sub(offset).div(safeRay);
      const direction = ray.mul(hit.x.min(hit.y).min(hit.z)).add(offset).normalize();
      const relative = offset.div(extent).abs();
      const inside = smoothstep(0.7, 1, relative.x.max(relative.y).max(relative.z)).oneMinus();
      // Fully rough diffuse IBL comes from the sky. The lightmap supplies local diffuse bounce.
      return mix(
        global.mul(skyVisibility()),
        local.context({ getUV: () => direction, getTextureLevel: () => level }),
        inside.mul(smoothstep(0.5, 1, level).oneMinus()),
      );
    })();
  }

  setSky(scene: Scene, sky: Texture) {
    scene.environmentNode ??= pmremTexture(sky).mul(skyVisibility());
  }

  dispose(scene: Scene) {
    scene.environmentNode = null;
    this.capture.clear();
    this.key.dispose();
    this.target?.dispose();
  }
}
