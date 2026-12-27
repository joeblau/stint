import { compileSurface } from './surface-compiler';
import { buffers } from './mesh';
import { localSurface } from './document';

self.onmessage = async ({ data }) => {
  try {
    const response = await fetch(data.url);
    if (!response.ok) throw Error('Survey unavailable');
    const bytes = new Uint8Array(await response.arrayBuffer());
    const raw =
      bytes[0] === 31 && bytes[1] === 139
        ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
        : new TextDecoder().decode(bytes);
    const document = JSON.parse(raw);
    if (data.pathsOnly) {
      self.postMessage(localSurface(data.track, document));
      return;
    }
    const layers = compileSurface(data.track, document);
    self.postMessage(layers, { transfer: buffers(Object.values(layers).flatMap((l) => Object.values(l))) });
  } catch {
    self.postMessage(null);
  }
};
