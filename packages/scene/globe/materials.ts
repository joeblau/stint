import { MeshBasicNodeMaterial, type Texture } from 'three/webgpu';
import {
  Fn, dot, exp, max, mix, normalView, positionLocal, positionViewDirection, pow, reflect,
  smoothstep, texture, vec2, vec3, vec4,
} from 'three/tsl';

/** Source photography is display encoded. Composite there, then return linear light. */
export function planetMaterial(dayMap: Texture, nightMap: Texture, cloudMap: Texture) {
  const material = new MeshBasicNodeMaterial({ toneMapped: false });
  material.colorNode = Fn(() => {
    const n = normalView.normalize();
    const sun = vec3(-.86, .47, -.18).normalize();
    const incidence = dot(n, sun);
    const daylight = smoothstep(-.17, .42, incidence);
    const grazing = dot(n, positionViewDirection).clamp().oneMinus();
    const albedo = texture(dayMap).rgb;
    const night = texture(nightMap).r;
    const clouds = texture(cloudMap).r;
    const ocean = smoothstep(.025, .19, albedo.b.sub(albedo.r));
    const luma = dot(albedo, vec3(.24, .62, .14));
    const twilight = vec3(.018, .032, .062).add(vec3(.145, .18, .245).mul(luma));
    const soil = mix(vec3(luma), albedo, .64).mul(vec3(.76, .86, .97));
    const glint = pow(max(dot(reflect(sun.negate(), n), positionViewDirection), 0), 13);
    const water = vec3(.009, .027, .07).add(albedo.mul(vec3(.07, .32, .48))).add(vec3(.26, .35, .43).mul(glint));
    const color = mix(twilight.mul(ocean.mul(.57).oneMinus()), mix(soil, water, ocean),
      daylight.mul(max(incidence, 0).mul(.66).add(.34)));
    const lights = vec3(1.55, 1.13, .69).mul(max(night.sub(.075), 0)).mul(smoothstep(.04, .43, incidence).oneMinus());
    const cloudLight = smoothstep(-.28, .80, incidence).mul(.7).add(.25);
    const air = mix(color.add(lights), vec3(.72, .87, 1).mul(cloudLight), smoothstep(.04, .98, clouds).mul(.72));
    const sunlight = smoothstep(-.68, .8, incidence).mul(.88).add(.12);
    return air.add(vec3(.12, .36, .68).mul(sunlight).mul(pow(grazing, 3)))
      .add(vec3(.48, .72, 1).mul(sunlight).mul(pow(grazing, 10)))
      .add(vec3(.56, .8, 1).mul(sunlight.add(.25)).mul(pow(grazing, 30))).pow(2.2);
  })();
  return material;
}

export function atmosphereMaterial() {
  const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, toneMapped: false });
  material.fragmentNode = Fn(() => {
    const p = positionLocal.xy;
    const d = p.length();
    d.lessThan(.999).discard();
    const h = max(d.sub(1), 0);
    const light = smoothstep(-.87, 1, dot(p.normalize(), vec2(-.84, .54))).mul(.9).add(.1);
    const density = exp(h.mul(-170)).mul(.45).add(exp(h.mul(-39)).mul(.36)).add(exp(h.mul(-12)).mul(.13));
    const tint = mix(vec3(.11, .41, .92), vec3(.63, .85, 1), exp(h.mul(-120)));
    return vec4(tint.pow(2.2), density.mul(light));
  })();
  return material;
}
