import type { WebGPURenderer } from 'three/webgpu';

// @types/three deliberately leaves GPUDevice opaque to support projects without WebGPU globals.
interface GPUDevice {
  adapterInfo?: { vendor: string; architecture: string; description: string; isFallbackAdapter?: boolean };
  limits: {
    maxComputeWorkgroupsPerDimension: number;
    maxColorAttachments: number;
    maxColorAttachmentBytesPerSample: number;
    maxTextureDimension2D: number;
  };
}

export interface StintCapabilities {
  backend: 'webgpu' | 'webgl2' | 'canvas2d';
  compute: boolean;
  mrt: boolean;
  floatTextures: boolean;
  maxTextureDimension2D: number;
  maxAnisotropy: number;
  isSoftwareGPU: boolean;
}
const fallback: StintCapabilities = Object.freeze({
  backend: 'canvas2d',
  compute: false,
  mrt: false,
  floatTextures: false,
  maxTextureDimension2D: 0,
  maxAnisotropy: 1,
  isSoftwareGPU: true,
});
const cache = new WeakMap<WebGPURenderer, StintCapabilities>();
const software = /swiftshader|llvmpipe|software|lavapipe|warp rasterizer/i;

/** All backend-specific probing lives here and executes once, after renderer.init(). */
export function capabilitiesOf(renderer: WebGPURenderer | null): StintCapabilities {
  if (!renderer) return fallback;
  const saved = cache.get(renderer);
  if (saved) return saved;
  const { device, gl } = renderer.backend as { device?: GPUDevice; gl?: WebGL2RenderingContext };
  const info = device?.adapterInfo;
  const debug = gl?.getExtension('WEBGL_debug_renderer_info');
  const isSoftwareGPU = gl
    ? software.test(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER))
    : !!info?.isFallbackAdapter || software.test([info?.vendor, info?.description, info?.architecture].join(' '));
  const result: StintCapabilities = {
    backend: device ? 'webgpu' : 'webgl2',
    compute: !!device && device.limits.maxComputeWorkgroupsPerDimension > 0,
    // The venue graph needs four simultaneous half-float render targets.
    mrt: !!device && device.limits.maxColorAttachments >= 4 && device.limits.maxColorAttachmentBytesPerSample >= 32,
    floatTextures: !!device || !!gl?.getExtension('EXT_color_buffer_float'),
    maxTextureDimension2D: device?.limits.maxTextureDimension2D ?? gl?.getParameter(gl.MAX_TEXTURE_SIZE) ?? 0,
    maxAnisotropy: renderer.getMaxAnisotropy(),
    isSoftwareGPU,
  };
  cache.set(renderer, result);
  return result;
}
