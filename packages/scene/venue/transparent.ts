import type { MeshBasicNodeMaterial } from 'three/webgpu';
import { mrt, vec4 } from 'three/tsl';

/** Optical glows and streaks do not write depth. Preserve the opaque geometry's
 * normals, velocity and roughness as well, so AO cannot darken a sprite quad. */
export function preserveSurface(material: MeshBasicNodeMaterial) {
  material.mrtNode = mrt({ normal: vec4(0), velocity: vec4(0), metalrough: vec4(0) });
}
