import type { Node, PerspectiveCamera, TextureNode } from 'three/webgpu';
import { Fn, getViewPosition, uniform, uv, vec2, vec4 } from 'three/tsl';

/** Estimate the unoccluded hemisphere axis from near-field screen-space
 * horizons. Test the rough specular cone against this bent visibility cone. */
export function specularVisibility(
  depth: TextureNode,
  normal: TextureNode,
  rough: Node<'float'>,
  visibility: Node<'float'>,
  camera: PerspectiveCamera,
) {
  const inverse = uniform(camera.projectionMatrixInverse),
    projection = uniform(camera.projectionMatrix);
  return Fn(() => {
    const point = uv(),
      eye = getViewPosition(point, depth.sample(point).r, inverse);
    const n = normal.sample(point).rgb.normalize();
    const bent = n.toVar();
    const radius = projection
      .mul(vec4(1, 1, 0, 0))
      .xy.mul(0.24)
      .div(eye.z.negate().max(0.3));
    for (let i = 0; i < 8; i++) {
      const angle = (i * Math.PI) / 4;
      const p = point.add(radius.mul(vec2(Math.cos(angle), Math.sin(angle)))).clamp(0, 1);
      const offset = getViewPosition(p, depth.sample(p).r, inverse).sub(eye);
      const length = offset.length().max(0.001);
      const direction = offset.div(length);
      const cosine = n.dot(direction).saturate();
      bent.subAssign(
        direction.sub(n.mul(cosine)).mul(cosine).mul(length.div(1.2).oneMinus().saturate()).mul(0.5),
      );
    }
    const reflection = eye.normalize().reflect(n);
    const cosCone = visibility.oneMinus().saturate().sqrt();
    const overlap = reflection
      .dot(bent.normalize())
      .sub(cosCone)
      .div(rough.mul(0.85).add(0.12))
      .add(0.5)
      .saturate();
    return visibility.mix(overlap, 1);
  })();
}
