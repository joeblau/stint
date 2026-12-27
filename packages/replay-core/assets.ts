/** Default bundled asset root served from Worker static ASSETS. */
export const DEFAULT_DATA_ROOT = '/stint/data';

const VERSIONED_PREFIX = /^(?:\/[^/]+)*\/v\/([a-f0-9]{24})$/;

/**
 * Normalize and validate a Stint asset data root.
 * Empty/unset resolves to `/stint/data`. Remote roots must be HTTPS URLs
 * without credentials, query, fragment, or path traversal, ending in `/v/<24-hex>`.
 */
export function normalizeDataRoot(value?: string | null): string {
  if (value == null || value === '') return DEFAULT_DATA_ROOT;
  if (typeof value !== 'string' || value.trim() !== value) {
    throw Error('Use /stint/data or an HTTPS URL with a versioned asset prefix.');
  }
  const stripped = value.replace(/\/+$/, '');
  if (stripped === DEFAULT_DATA_ROOT) return DEFAULT_DATA_ROOT;
  if (value.includes('?') || value.includes('#') || value.includes('\\') || /\s/.test(value)) {
    throw Error('Use an HTTPS URL with a versioned asset prefix.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error('Use an HTTPS URL with a versioned asset prefix.');
  }
  const schemeEnd = value.indexOf('://');
  const slashAfterOrigin = schemeEnd >= 0 ? value.indexOf('/', schemeEnd + 3) : -1;
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    slashAfterOrigin < 0
  ) {
    throw Error('Use an HTTPS URL with a versioned asset prefix.');
  }
  const rawPath = value.slice(slashAfterOrigin).replace(/\/+$/, '');
  const pathname = url.pathname.replace(/\/+$/, '');
  if (rawPath !== pathname || rawPath.includes('//') || !VERSIONED_PREFIX.test(pathname)) {
    throw Error('Use an HTTPS URL with a versioned asset prefix.');
  }
  return url.origin + pathname;
}

/** Extract the 24-hex release revision from a remote data root, or undefined for `/stint/data`. */
export function dataRootRevision(value?: string | null): string | undefined {
  const canonical = normalizeDataRoot(value);
  if (canonical === DEFAULT_DATA_ROOT) return undefined;
  return VERSIONED_PREFIX.exec(new URL(canonical).pathname)?.[1];
}

export function isRemoteDataRoot(value?: string | null): boolean {
  return normalizeDataRoot(value) !== DEFAULT_DATA_ROOT;
}

/** Canonical equality check between two data roots (returns false if either is malformed). */
export function dataRootsEqual(a?: string | null, b?: string | null): boolean {
  try {
    return normalizeDataRoot(a) === normalizeDataRoot(b);
  } catch {
    return false;
  }
}

/** Validate both data roots and throw if their canonical values diverge. */
export function assertDataRootsEqual(
  expected: string | null | undefined,
  actual: string | null | undefined,
  context?: string,
): string {
  const left = normalizeDataRoot(expected);
  const right = normalizeDataRoot(actual);
  if (left !== right) {
    const prefix = context ? `Data root mismatch (${context})` : 'Data root mismatch';
    throw Error(`${prefix}: expected ${left}, got ${right}`);
  }
  return left;
}

/** Deployment may override the asset origin with a versioned public prefix. */
export const dataRoot = normalizeDataRoot(process.env.NEXT_PUBLIC_STINT_DATA_URL);
export function dataUrl(path: string) {
  return dataRoot + '/' + path.replace(/^\/+/, '');
}
