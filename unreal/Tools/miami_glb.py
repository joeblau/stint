"""Shared glTF writer for the Miami venue, fleet and onboard meshes."""
import json
import struct

import numpy as np


def tangents(positions, normals, uv, indices):
    # The same tangent frame must reach both Metal and Interchange, including
    # mirrored strips on the two sides of the road. Skip collapsed UVs.
    tri = indices.reshape(-1, 3)
    p, t = positions[tri].astype(float), uv[tri].astype(float)
    edge1, edge2 = p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]
    (u1,v1), (u2,v2) = (t[:, 1]-t[:, 0]).T, (t[:, 2]-t[:, 0]).T
    det = u1*v2-u2*v1
    inv = np.divide(1, det, out=np.zeros_like(det), where=np.abs(det) > 1e-10)
    def accumulate(a,b):
        vectors = edge1*(a*inv)[:,None] - edge2*(b*inv)[:,None]
        value = np.zeros(positions.shape)
        for corners in tri.T:
            np.add.at(value,corners,vectors)
        return value
    n = normals.astype(float)
    tangent = accumulate(v2,v1)
    tangent -= n * (n*tangent).sum(1)[:,None]
    missing = np.linalg.norm(tangent,axis=1) < 1e-6
    tangent[missing] = np.cross(n[missing],np.eye(3)[np.argmin(abs(n[missing]),axis=1)])
    tangent /= np.linalg.norm(tangent,axis=1)[:,None]
    sign = np.where((np.cross(n,tangent)*accumulate(-u2,-u1)).sum(1) < 0, -1, 1)
    return np.column_stack([tangent,sign])


class GLB:
    def __init__(self):
        self.data = bytearray()
        self.doc = {k: [] for k in ('meshes', 'nodes', 'materials', 'textures', 'images', 'accessors', 'bufferViews')}
        self.doc.update(asset={'version': '2.0', 'generator': 'Stint Miami'}, scene=0, scenes=[{'nodes': []}])
        self.images = {}
        self.materials = {}

    def blob(self, b):
        offset = len(self.data)
        self.data.extend(b)
        self.data.extend(bytes(-len(b) % 4))
        views = self.doc['bufferViews']
        views.append(dict(buffer=0, byteOffset=offset, byteLength=len(b)))
        return len(views) - 1

    def accessor(self, a, indices=False):
        n = a.shape[1]
        a = a.astype('<u4' if indices else '<f4')
        assert np.isfinite(a).all()
        entry = dict(bufferView=self.blob(a.tobytes()), componentType=5125 if indices else 5126,
                     type='SCALAR' if indices else 'VEC' + str(n), count=len(a))
        if n == 3:
            entry.update(min=a.min(0).tolist(), max=a.max(0).tolist())
        self.doc['accessors'].append(entry)
        return len(self.doc['accessors']) - 1

    def texture(self, path):
        if path not in self.images:
            i = len(self.images)
            self.images[path] = i
            self.doc['images'].append(dict(name='TX_' + path.parent.name + '_' + path.stem,
                                           bufferView=self.blob(path.read_bytes()),
                                           mimeType='image/png' if path.suffix == '.png' else 'image/jpeg'))
            self.doc['textures'].append(dict(source=i))
        return dict(index=self.images[path])

    def mat(self, name, color=(1, 1, 1), diffuse=None, normal=None, rough=.77, metal=0, mask=False, arm=None):
        props = dict(baseColorFactor=[*color, 1], roughnessFactor=rough, metallicFactor=metal)
        m = dict(name='M_' + name, pbrMetallicRoughness=props, doubleSided=True)
        if diffuse:
            props['baseColorTexture'] = self.texture(diffuse)
        if normal:
            m['normalTexture'] = dict(**self.texture(normal), scale=.57)
        if arm:
            tex = self.texture(arm)
            props['metallicRoughnessTexture'] = tex
            m['occlusionTexture'] = tex
        if mask:
            m.update(alphaMode='MASK', alphaCutoff=.25)
        self.materials[name] = len(self.doc['materials'])
        self.doc['materials'].append(m)

    def primitive(self, positions, normals, uv, indices, mat, colors=None):
        assert indices.max() < len(positions) and indices.min() >= 0
        attrib = dict(POSITION=self.accessor(positions), NORMAL=self.accessor(normals),
                      TEXCOORD_0=self.accessor(uv))
        if 'normalTexture' in self.doc['materials'][self.materials[mat]]:
            attrib['TANGENT'] = self.accessor(tangents(positions, normals, uv, indices))
        if colors is not None:
            attrib['COLOR_0'] = self.accessor(np.clip(colors, 0, 1))
        return dict(attributes=attrib, indices=self.accessor(indices.reshape(-1, 1), True),
                    material=self.materials[mat])

    def mesh(self, name, primitives):
        i = len(self.doc['meshes'])
        self.doc['meshes'].append(dict(name=name, primitives=primitives))
        self.doc['nodes'].append(dict(name=name, mesh=i))
        self.doc['scenes'][0]['nodes'].append(i)

    def write(self, path):
        self.doc['buffers'] = [dict(byteLength=len(self.data))]
        header = json.dumps(self.doc, separators=(',', ':')).encode()
        header += b' ' * (-len(header) % 4)
        with path.open('wb') as f:
            f.write(struct.pack('<4sIII4s', b'glTF', 2, 28+len(header)+len(self.data), len(header), b'JSON'))
            f.write(header)
            f.write(struct.pack('<I4s', len(self.data), b'BIN\0'))
            f.write(self.data)
        print(path.name, len(self.doc['meshes']), 'meshes', path.stat().st_size, 'bytes')
