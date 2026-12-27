import { dataUrl } from '@stint/replay-core/assets';

/** Keep this leaf module free of Three.js so the library can list files without loading the renderer. */
export const overviewFiles = ['overview.glb', 'overview.webp', 'wheel.webp'] as const;
export const detailFiles = [
  'detail.glb',
  'liveries.webp',
  'paint-orm.png',
  'tyre.webp',
  'tyre-orm.webp',
  'tyre-normal.webp',
] as const;
export const cockpitFiles = ['cockpit.glb'] as const;
export const carURL = (file: string) => dataUrl('cars/' + file);
export const meshbinFiles = ['car-overview.meshbin', 'car-detail.meshbin'] as const;
export const gpuName = (file: string) => file.replace(/\.(webp|png)$/, '.ktx2');
export const textureFiles = [...overviewFiles.slice(1), ...detailFiles.slice(1)];
export const gpuFiles = textureFiles.map(gpuName);
export const assetURLs = [...overviewFiles, ...detailFiles, ...cockpitFiles, ...meshbinFiles, ...gpuFiles].map(carURL);

// The source livery UVs are local to each tile. The grid order is bundled into both exporter and viewer.
export const atlasColumns = 6;
export const atlasRows = 4;
