/** Deployment may override the asset origin with a versioned public prefix. */
export const dataRoot = (process.env.NEXT_PUBLIC_STINT_DATA_URL || '/stint/data').replace(/\/+$/, '');
export function dataUrl(path: string) {
  return dataRoot + '/' + path.replace(/^\/+/, '');
}
