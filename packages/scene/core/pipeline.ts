import { RenderPipeline, type Camera, type Scene, type WebGPURenderer } from 'three/webgpu';
import { metalness, mrt, normalView, output, pass, roughness, vec4, velocity } from 'three/tsl';
import { capabilitiesOf } from './capabilities';

/** Owns the G-buffer and output transform. Effects attach to pipeline.outputNode. */
export class StintRenderPipeline {
  readonly pipeline: RenderPipeline;
  readonly scenePass;
  readonly hasMRT: boolean;
  constructor(renderer: WebGPURenderer, scene: Scene, camera: Camera, useMRT = true) {
    this.hasMRT = useMRT && capabilitiesOf(renderer).mrt;
    // Temporal resolve needs single-sample velocity and depth, independent of canvas MSAA.
    const base = (this.scenePass = pass(scene, camera, this.hasMRT ? { samples: 0 } : undefined));
    if (this.hasMRT) {
      base.setMRT(mrt({ output, normal: normalView, velocity, metalrough: vec4(metalness, roughness, 0, 1) }));
      for (const key of ['normal', 'velocity', 'metalrough']) base.getTextureNode(key);
    }
    this.pipeline = new RenderPipeline(renderer, base.getTextureNode('output'));
  }
  render() {
    this.pipeline.render();
  }
  dispose() {
    this.pipeline.dispose();
    this.scenePass.dispose();
  }
}
