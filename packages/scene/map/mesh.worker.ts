import { decodeAtlas } from './atlas';
import { compileAtlas, buffers } from './mesh';

self.onmessage = async ({ data }) => {
  try {
    const response = await fetch(data.url);
    if (!response.ok) throw Error('Map unavailable');
    const mesh = compileAtlas(decodeAtlas(data.track, await response.json()));
    self.postMessage(mesh, { transfer: buffers([mesh.land, mesh.strokes, mesh.buildings]) });
  } catch {
    self.postMessage(null);
  }
};
