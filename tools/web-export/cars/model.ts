import { readFileSync } from 'node:fs';
import { CatmullRomCurve3, MathUtils, TubeGeometry, Vector3 } from 'three';
import { type Part, type Source, pack } from '../venues/glb';
import { flapHinge } from '../../../packages/scene/cars/pose';

const neutral = { name: 'Carbon', color: [.024, .026, .031], roughness: .39, metalness: .14 };

/** CAR1 is the immutable mesh shared with SceneKit. Its flap and wheels are already pivot-relative. */
export function readCar(path: string): Part[] {
  const src = readFileSync(path);
  if (src.toString('ascii', 0, 4) !== 'CAR1') throw new Error('Not a CAR1 file: ' + path);
  let cursor = 4;
  const parts = ['Body', 'Flap', 'Front', 'Rear'].map(name => {
    const count = src.readUInt32LE(cursor), size = src.readUInt32LE(cursor + 4);
    cursor += 8;
    if (!count || count > 65536 || !size || size % 3 || cursor + 48*count + 2*size > src.length)
      throw new Error('Corrupted CAR1 part ' + name);
    const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
    const uv = new Float32Array(count * 2), colors = new Float32Array(count * 4);
    for (let i = 0; i < count; i++, cursor += 48) {
      let offset = cursor;
      for (const [dst, width] of [[positions,3], [normals,3], [uv,2], [colors,4]] as const) {
        for (let k = 0; k < width; k++, offset += 4) dst[i*width+k] = src.readFloatLE(offset);
      }
    }
    const indices = new Uint32Array(size);
    for (let i = 0; i < size; i++, cursor += 2) indices[i] = src.readUInt16LE(cursor);
    return { name, positions, normals, uv, colors, indices, material: neutral };
  });
  if (cursor !== src.length) throw new Error('Trailing data in CAR1: ' + path);
  return parts;
}

/** Keep the shared car and its mechanical hardware in one draw. */
function join(a: Part, b: Part): Part {
  const merge = (l: Float32Array, r: Float32Array) => {
    const dst = new Float32Array(l.length + r.length);
    dst.set(l); dst.set(r, l.length);
    return dst;
  };
  if (!a.colors || !b.colors) throw new Error('Baked fleet vertex colors are required');
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices);
  indices.set(b.indices.map(n => n + a.positions.length / 3), a.indices.length);
  return {
    name: 'Body', positions: merge(a.positions,b.positions), normals: merge(a.normals,b.normals),
    uv: merge(a.uv,b.uv), colors: merge(a.colors,b.colors), indices, material: neutral,
  };
}

function lampPlate(body: Part) {
  // Keep the black mounting plate visually separate from the individual rear LED lenses.
  for (let i = 0; i < body.positions.length / 3; i++) {
    const x = body.positions[i * 3], y = body.positions[i * 3 + 1], z = body.positions[i * 3 + 2];
    if (Math.abs(x) <= .056 && z > 2.37 && y >= .25 && y <= .46) {
      body.uv[i * 2] = 144 / 512;
      body.uv[i * 2 + 1] = 480 / 512;
    }
  }
}

/** Match the 3 × 5 rear light in bake-fleet.py using the tracked body and separate lenses. */
export function readDetail(path: string): Part[] {
  const [body, ...parts] = readCar(path);
  lampPlate(body);
  // Remove the five static white reflectors from the baked CAR1 version.
  const { positions: p, indices } = body;
  let count = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i], b = 3 * indices[i + 1], c = 3 * indices[i + 2];
    if (Math.abs(p[a] + p[b] + p[c]) < .15 && p[a + 2] + p[b + 2] + p[c + 2] > 3 * 2.4041) continue;
    indices.copyWithin(count, i, i + 3);
    count += 3;
  }
  body.indices = indices.slice(0, count);
  const vertices: number[] = [], normals: number[] = [], faces: number[] = [];
  for (let row = 0; row < 5; row++) {
    for (let col = -1; col <= 1; col++) {
      const start = vertices.length / 3;
      for (let j = 0; j < 10; j++) {
        const angle = j * Math.PI / 5, x = Math.cos(angle), y = Math.sin(angle);
        vertices.push(.031 * col + .012 * x, .283 + .037 * row + .014 * y, 2.406);
        normals.push(.28 * x, .28 * y, .96);
        if (j > 1) faces.push(start, start + j - 1, start + j);
      }
    }
  }
  return [body, ...parts, {
    name: 'LED', material: neutral, positions: new Float32Array(vertices), normals: new Float32Array(normals),
    indices: new Uint32Array(faces), uv: new Float32Array(vertices.length / 3 * 2),
  }];
}

export function readFleet(source: Source): Part[] {
  const name = [...source.meshes.keys()].find(key => key.startsWith('Car_'));
  if (!name) throw new Error('No car geometry in fleet bake.');
  const [body, flap, hardware, light] = source.parts(name, source);
  lampPlate(body);
  // The native fleet was baked into one rigid model. Undo its hinge translation
  // so the web player can rotate the actual rear flap about its trailing edge.
  const local = flap.positions.map((n, i) => n - flapHinge[i % 3]);
  const wheel = (name: string) => {
    const part = source.parts('Wheel_' + name, source)[0];
    // Looking at the outer face, increasing source U goes left around the rim.
    // Reflect the sidewall UVs before mirroring the left wheel to keep its lettering readable.
    return { ...part, name, uv: part.uv.map((n, i) => i % 2 === 0 ? 1 - n : n) };
  };
  return [
    join(body, hardware),
    { ...flap, name: 'Flap', positions: local },
    wheel('Front'),
    wheel('Rear'),
    { ...light, name: 'LED' },
  ];
}

/** The same measured centreline and lip sections as bake-cockpit.py, using only tracked inputs. */
export function fallbackCockpit() {
  const half = [
    [.086,.923,-.787], [.17,.92,-.758], [.251,.911,-.707], [.312,.892,-.64],
    [.353,.862,-.554], [.368,.827,-.462], [.36,.789,-.37], [.337,.747,-.298],
  ];
  const path = [...half.slice().reverse().map(([x,y,z]) => [-x,y,z]), [0,.925,-.796], ...half];
  const curve = new CatmullRomCurve3(path.map(([x,y,z]) => new Vector3(x,y,z)));
  const length = curve.getLength(), up = new Vector3(0, 1, 0);
  type Strip = [start: number, end: number, steps: number, offset?: number, lip?: boolean];

  function sweep(name: string, material: typeof neutral, strips: Strip[]): Part {
    const vertices: number[] = [], normals: number[] = [], uv: number[] = [], faces: number[] = [];
    const sides = 24;
    for (const [start, end, steps, offset = 0, lip = false] of strips) {
      const w = (lip ? .057 : .078) + offset, h = (lip ? .0048 : .041) + offset;
      for (let i = 0; i <= steps; ++i) {
        const s = MathUtils.lerp(start, end, i / steps);
        const t = MathUtils.clamp(s / length + .5, 0, 1);
        const tangent = curve.getTangentAt(t);
        const inward = tangent.clone().cross(up).normalize();
        const top = inward.clone().cross(tangent).normalize();
        const center = curve.getPointAt(t)
          .addScaledVector(inward, .032 * MathUtils.smoothstep(Math.abs(s), .17, .35) - (lip ? .019 : 0))
          .addScaledVector(top, .026 * MathUtils.smoothstep(Math.abs(s), .22, .49) + (lip ? .039 : 0));
        for (let j = 0; j <= sides; ++j) {
          const angle = j * Math.PI * 2 / sides, x = Math.cos(angle), y = Math.sin(angle);
          const point = center.clone().addScaledVector(inward, x * w).addScaledVector(top, y * h);
          const normal = inward.clone().multiplyScalar(x / w).addScaledVector(top, y / h).normalize();
          const a = vertices.length / 3, b = a + sides + 1;
          vertices.push(point.x, point.y, point.z);
          normals.push(normal.x, normal.y, normal.z);
          uv.push(s / .096, j * 4 / sides);
          if (j < sides && i < steps) faces.push(a, b, a + 1, a + 1, b, b + 1);
        }
      }
    }
    return {
      name, material, positions: new Float32Array(vertices), normals: new Float32Array(normals),
      uv: new Float32Array(uv), indices: new Uint32Array(faces),
    };
  }

  const stay = new TubeGeometry(new CatmullRomCurve3([
    new Vector3(0,.68,-1.1), new Vector3(0,.75,-1.045),
    new Vector3(0,.87,-.88), new Vector3(0,.925,-.796),
  ]), 24, .03, 16);
  const stanchion = {
    name: 'Stay', material: neutral, positions: new Float32Array(stay.attributes.position.array),
    normals: new Float32Array(stay.attributes.normal.array), uv: new Float32Array(stay.attributes.uv.array),
    indices: new Uint32Array(stay.index!.array),
  };
  stay.dispose();
  return pack([
    sweep('Halo', neutral, [[-length / 2, length / 2, 96]]),
    sweep('Trim', { ...neutral, name: 'Trim', color: [.034, .042, .059], roughness: .29 }, [
      [-.285, .285, 48, 0, true], [-.211, -.171, 6, .0016], [.171, .211, 6, .0016],
    ]),
    sweep('Seams', { ...neutral, name: 'Titanium', color: [.35, .39, .42], metalness: .88 }, [
      [-.216, -.213, 1, .0012], [.213, .216, 1, .0012], [-.014, -.011, 1, .001], [.011, .014, 1, .001],
    ]),
    sweep('Alignment', { ...neutral, name: 'Stripe', color: [.91, .62, .052] }, [
      [-.007, .007, 3, .0011], [-.007, .007, 3, .0008, true],
    ]),
    stanchion,
  ], { terrain: false });
}
