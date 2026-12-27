import { replayIdentity } from "@stint/replay-core/history/wire";
import type { Asset, Body, Pack } from "./inventory";
import { committed, isNotFoundError, isOpfsUnavailableError, openDB, read } from "./db";
import { withContentLock, withCrossTabLock, withMaintenanceLock } from "./lock";

export const LEGACY = "stint-packs-v1";
export const FILES = "stint-content-v1";
export const INDEX = "stint-packs-v2";
const contentKey = (hash: string) => "/stint/_content/" + hash;
const HEX64 = /^[0-9a-f]{64}$/;

export interface PackRecord {
  id: string;
  saved?: Pack;
  draft?: Pack;
  importing?: Pack;
  writeToken?: string;
  updatedAt?: number;
  verifiedAt?: number;
  exclusiveBytes?: number;
  totalBytes?: number;
}

export interface BlobRecord {
  sha256: string;
  bytes: number;
  backend: "opfs" | "cache";
  contentType: string;
  refs: string[];
  deleting?: boolean;
  unreferencedSince?: number;
}

export interface CommitOptions {
  signal?: AbortSignal;
  /** Compare-and-swap token. `null` matches a missing row or a row without a token. */
  expectedToken?: string | null;
  /** Throw PackConflictError instead of silently skipping when expectedToken mismatches. */
  throwOnMismatch?: boolean;
  /** Caller already holds the maintenance lock (shared or exclusive). */
  hasMaintenanceLock?: boolean;
  /** Propagate physical unlink failures instead of leaving tombstones silently. */
  throwOnPruneError?: boolean;
}

export class PackConflictError extends Error {
  constructor(message = "Offline pack changed while saving. Try again.") {
    super(message);
    this.name = "PackConflictError";
  }
}

export function generateWriteToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return withCrossTabLock(name, fn);
}

export function isCanonicalPackId(id: unknown): id is string {
  if (typeof id !== "string" || !id) return false;
  const key = id.startsWith("preview-") ? id.slice("preview-".length) : id;
  if (!key || key.startsWith("preview-")) return false;
  try {
    replayIdentity(key);
    return true;
  } catch {
    return false;
  }
}

function isValidAssetUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url || url.includes("\0")) return false;
  if (url.startsWith("/")) return !url.split("/").includes("..");
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.pathname.split("/").includes("..");
  } catch {
    return false;
  }
}

export function isValidAsset(file: unknown): file is Asset {
  if (!file || typeof file !== "object" || Array.isArray(file)) return false;
  const candidate = file as Record<string, unknown>;
  return isValidAssetUrl(candidate.url) &&
    typeof candidate.sha256 === "string" && HEX64.test(candidate.sha256) &&
    typeof candidate.bytes === "number" && Number.isSafeInteger(candidate.bytes) && candidate.bytes >= 1;
}

export function isValidPack(pack: unknown): pack is Pack {
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) return false;
  const candidate = pack as Record<string, unknown>;
  if (candidate.source !== "historical" && candidate.source !== "preview") return false;
  if (candidate.revision !== undefined && typeof candidate.revision !== "string") return false;
  if (candidate.dataRoot !== undefined && typeof candidate.dataRoot !== "string") return false;
  if (candidate.year !== undefined && (typeof candidate.year !== "number" || !Number.isSafeInteger(candidate.year) ||
      candidate.year < 1950 || candidate.year > 2100)) return false;
  if (candidate.circuitId !== undefined && (typeof candidate.circuitId !== "string" || !candidate.circuitId)) return false;
  if (candidate.imported !== undefined && typeof candidate.imported !== "boolean") return false;
  if (candidate.shell !== undefined && typeof candidate.shell !== "string") return false;
  if (candidate.streams !== undefined && (!Array.isArray(candidate.streams) ||
      !candidate.streams.every(item => typeof item === "string"))) return false;
  if (candidate.missing !== undefined && (!Array.isArray(candidate.missing) ||
      !candidate.missing.every(item => typeof item === "string"))) return false;
  if (!Array.isArray(candidate.files) || !candidate.files.every(isValidAsset)) return false;
  return true;
}

/** Validate and sanitize a persisted or migrated pack record independently.
 * Invalid descriptor fields or records are quarantined with a warning instead
 * of failing the entire library read (#75). */
export function sanitizePackRecord(raw: unknown): PackRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    console.warn("[stint/offline] Quarantining non-object pack record.");
    return undefined;
  }
  const row = raw as Record<string, unknown>;
  if (!isCanonicalPackId(row.id)) {
    console.warn("[stint/offline] Quarantining pack record with invalid id:", row.id);
    return undefined;
  }
  const id = row.id;
  let saved: Pack | undefined;
  let draft: Pack | undefined;
  let importing: Pack | undefined;
  let hadInvalidField = false;

  for (const slot of ["saved", "draft", "importing"] as const) {
    const value = row[slot];
    if (value === undefined) continue;
    if (isValidPack(value)) {
      if (slot === "saved") saved = value;
      else if (slot === "draft") draft = value;
      else importing = value;
    } else {
      hadInvalidField = true;
      console.warn(`[stint/offline] Quarantining malformed '${slot}' descriptor on pack '${id}'.`);
    }
  }

  if (!saved && !draft && !importing) {
    if (!hadInvalidField) {
      console.warn(`[stint/offline] Ignoring empty pack record '${id}'.`);
    }
    return undefined;
  }

  return {
    id,
    ...(saved && { saved }),
    ...(draft && { draft }),
    ...(importing && { importing }),
    ...(typeof row.writeToken === "string" && { writeToken: row.writeToken }),
    ...(typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) && { updatedAt: row.updatedAt }),
    ...(typeof row.verifiedAt === "number" && Number.isFinite(row.verifiedAt) && { verifiedAt: row.verifiedAt }),
    ...(typeof row.exclusiveBytes === "number" && Number.isFinite(row.exclusiveBytes) && { exclusiveBytes: row.exclusiveBytes }),
    ...(typeof row.totalBytes === "number" && Number.isFinite(row.totalBytes) && { totalBytes: row.totalBytes }),
  };
}

function assertValidPackRecord(id: string, record: PackRecord): void {
  if (!isCanonicalPackId(id) || record.id !== id) {
    throw new Error(`Invalid pack identity '${id}'.`);
  }
  for (const slot of ["saved", "draft", "importing"] as const) {
    const descriptor = record[slot];
    if (descriptor !== undefined && !isValidPack(descriptor)) {
      throw new Error(`Invalid '${slot}' descriptor for pack '${id}'.`);
    }
  }
  if (!record.saved && !record.draft && !record.importing) {
    throw new Error(`Pack record '${id}' has no descriptors.`);
  }
}

export function notifyLibraryChanged(id: string, options?: { deletedImported?: boolean }): void {
  const payload = options?.deletedImported
    ? { type: "stint-library", id, deletedImported: true }
    : { type: "stint-library", id };
  try {
    if (typeof navigator !== "undefined") {
      navigator.serviceWorker?.controller?.postMessage(payload);
    }
  } catch { /* Worker access can be revoked after page load. */ }
  try {
    if (typeof BroadcastChannel === "function") {
      const bc = new BroadcastChannel("stint-library");
      try {
        bc.postMessage(payload);
      } finally {
        bc.close();
      }
    }
  } catch { /* Private browsing can disable BroadcastChannel. */ }
}

async function directory(create = false) {
  const root = await navigator.storage.getDirectory();
  const stint = await root.getDirectoryHandle("stint", { create });
  return stint.getDirectoryHandle("content", { create });
}

async function opfsFile(hash: string) {
  const handle = await (await directory()).getFileHandle(hash);
  return handle.getFile();
}

function extractContentHash(url: string): string | undefined {
  const match = /\/stint\/_content\/([0-9a-f]{64})$/.exec(url);
  if (match) return match[1];
  const tail = url.slice(-64);
  return HEX64.test(tail) ? tail : undefined;
}

async function* directoryEntryNames(dir: FileSystemDirectoryHandle): AsyncIterable<string> {
  const iterable = dir as FileSystemDirectoryHandle & {
    keys?: () => AsyncIterable<string>;
    entries?: () => AsyncIterable<[string, FileSystemHandle]>;
    values?: () => AsyncIterable<FileSystemHandle>;
  };
  if (typeof iterable.keys === "function") {
    for await (const name of iterable.keys()) yield name;
  } else if (typeof iterable.entries === "function") {
    for await (const [name] of iterable.entries()) yield name;
  } else if (typeof iterable.values === "function") {
    for await (const handle of iterable.values()) yield handle.name;
  }
}

async function removeEntrySafe(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await dir.removeEntry(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === "InvalidModificationError") {
      await dir.removeEntry(name, { recursive: true });
      return;
    }
    throw error;
  }
}

export async function content(cache: Cache, hash: string) {
  const local = await cache.match(contentKey(hash));
  return local ?? await opfsFile(hash).catch(() => undefined);
}

export async function storedHashes(cache: Cache) {
  const hashes = new Set<string>();
  for (const key of await cache.keys()) {
    const hash = extractContentHash(key.url);
    if (hash) hashes.add(hash);
  }
  try {
    if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
      const dir = await directory();
      for await (const hash of directoryEntryNames(dir)) hashes.add(hash);
    }
  } catch { /* The Cache API remains available without OPFS. */ }
  return hashes;
}

export async function store(cache: Cache, file: Asset, body: Body) {
  let backend: BlobRecord["backend"] = "cache";
  if (file.bytes > 65_536 && typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
    try {
      const handle = await (await directory(true)).getFileHandle(file.sha256, { create: true });
      const writer = await handle.createWritable();
      try {
        await writer.write(body.bytes);
        await writer.close();
        backend = "opfs";
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "QuotaExceededError") throw error;
    }
  }
  if (backend === "cache") {
    await cache.put(contentKey(file.sha256), new Response(body.bytes, {
      headers: { "Content-Type": body.type, "Content-Length": String(file.bytes), "X-Content-Type-Options": "nosniff" },
    }));
  } else await cache.delete(contentKey(file.sha256));
  await withContentLock(async () => {
    const tx = (await openDB()).transaction("blobs", "readwrite");
    const blobs = tx.objectStore("blobs");
    const lookup = blobs.get(file.sha256);
    lookup.onsuccess = () => {
      const existing = lookup.result as BlobRecord | undefined;
      if (existing && !existing.deleting) {
        blobs.put({ ...existing, backend, contentType: body.type });
      }
    };
    await committed(tx);
  });
}

function collectReferencedHashes(rows: Iterable<PackRecord>): Set<string> {
  const referenced = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    for (const pack of [row.saved, row.draft, row.importing]) {
      if (!pack || !Array.isArray(pack.files)) continue;
      for (const file of pack.files) {
        if (isValidAsset(file)) referenced.add(file.sha256);
      }
    }
  }
  return referenced;
}

function isImportedRow(row?: PackRecord): boolean {
  return Boolean(row?.saved?.imported || row?.draft?.imported || row?.importing?.imported);
}

async function deleteBlobPhysical(hash: string, backend: BlobRecord["backend"]): Promise<void> {
  const errors: unknown[] = [];

  if (typeof globalThis.caches !== "undefined") {
    try {
      const cache = await caches.open(FILES);
      const removed = await cache.delete(contentKey(hash));
      if (!removed && await cache.match(contentKey(hash))) {
        errors.push(new Error(`Failed to remove cached blob ${hash}.`));
      }
    } catch (error) {
      errors.push(error);
    }
  }

  const hasGetDir = typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
  if (hasGetDir) {
    let root: FileSystemDirectoryHandle | undefined;
    try {
      root = await navigator.storage.getDirectory();
    } catch (error) {
      if (backend === "opfs" || !isOpfsUnavailableError(error)) {
        errors.push(error);
      }
    }
    if (root) {
      try {
        const stint = await root.getDirectoryHandle("stint");
        const dir = await stint.getDirectoryHandle("content");
        await removeEntrySafe(dir, hash);
      } catch (error) {
        if (!isNotFoundError(error)) {
          errors.push(error);
        }
      }
    }
  } else if (backend === "opfs") {
    errors.push(new Error(`OPFS unavailable to remove blob ${hash}.`));
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `Failed to delete blob ${hash}.`);
}

/** Recheck references inside the content lock/transaction, physically unlink
 * tombstoned blobs, and ONLY delete their IndexedDB metadata rows once
 * physical removal succeeds (#61, #62). */
async function pruneTombstonedBlobsLocked(): Promise<unknown[]> {
  const db = await openDB();
  const initialTx = db.transaction(["packs", "blobs"], "readonly");
  const [initialPacks, initialBlobs] = await Promise.all([
    read<PackRecord[]>(initialTx.objectStore("packs").getAll()),
    read<BlobRecord[]>(initialTx.objectStore("blobs").getAll()),
  ]);
  const initialReferenced = collectReferencedHashes(initialPacks);
  const candidates = initialBlobs.filter(blob =>
    blob && typeof blob.sha256 === "string" &&
    (blob.deleting || !Array.isArray(blob.refs) || blob.refs.length === 0) &&
    !initialReferenced.has(blob.sha256),
  );
  if (!candidates.length) return [];

  const errors: unknown[] = [];
  for (const candidate of candidates) {
    // Recheck live references right before physical unlink (#61).
    const checkTx = db.transaction(["packs", "blobs"], "readonly");
    const [latestPacks, latestBlob] = await Promise.all([
      read<PackRecord[]>(checkTx.objectStore("packs").getAll()),
      read<BlobRecord | undefined>(checkTx.objectStore("blobs").get(candidate.sha256)),
    ]);
    const latestReferenced = collectReferencedHashes(latestPacks);
    if (latestReferenced.has(candidate.sha256) || !latestBlob ||
        (!latestBlob.deleting && Array.isArray(latestBlob.refs) && latestBlob.refs.length > 0)) {
      continue;
    }

    try {
      await deleteBlobPhysical(candidate.sha256, latestBlob.backend);
    } catch (error) {
      errors.push(error);
      // Keep tombstone in `blobs` so subsequent prunes/sweeps retry deletion (#62).
      continue;
    }

    // Only delete the metadata row AFTER physical unlink succeeds, rechecking references atomically.
    const finalizeTx = db.transaction(["packs", "blobs"], "readwrite");
    const packsStore = finalizeTx.objectStore("packs");
    const blobsStore = finalizeTx.objectStore("blobs");
    const packsReq = packsStore.getAll();
    const blobReq = blobsStore.get(candidate.sha256);
    blobReq.onsuccess = () => {
      const currentBlob = blobReq.result as BlobRecord | undefined;
      if (!currentBlob) return;
      const currentReferenced = collectReferencedHashes(packsReq.result as PackRecord[]);
      if (!currentReferenced.has(candidate.sha256) &&
          (currentBlob.deleting || !Array.isArray(currentBlob.refs) || currentBlob.refs.length === 0)) {
        blobsStore.delete(candidate.sha256);
      }
    };
    await committed(finalizeTx);
  }
  return errors;
}

/** Retry any pending tombstoned blob deletions. */
export async function prunePendingBlobs(options?: { hasMaintenanceLock?: boolean }): Promise<void> {
  const run = () => withContentLock(async () => {
    const errors = await pruneTombstonedBlobsLocked();
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Failed to prune pending blobs.");
  });
  if (options?.hasMaintenanceLock) return run();
  return withMaintenanceLock("shared", run);
}

/** Rebuild ref counts and mark newly unreferenced blobs with deletion tombstones
 * in one atomic IDB transaction, then prune tombstoned blobs under the content lock.
 * Caller MUST hold `withContentLock`. */
async function updateLocked(
  change: (packs: Map<string, PackRecord>) => boolean | void,
  options?: { signal?: AbortSignal; throwOnPruneError?: boolean; onCommitted?: (applied: boolean) => void },
): Promise<{ applied: boolean; pruneErrors: unknown[] }> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const tx = (await openDB()).transaction(["packs", "blobs"], "readwrite");
  const cancel = () => { try { tx.abort(); } catch { /* Already committed. */ } };
  if (signal?.aborted) { tx.abort(); signal.throwIfAborted(); }
  signal?.addEventListener("abort", cancel, { once: true });
  const packs = tx.objectStore("packs"), blobs = tx.objectStore("blobs");
  const oldPacks = packs.getAll(), oldBlobs = blobs.getAll();
  let applied = true;
  let hasTombstones = false;
  let changeError: unknown;
  let threw = false;

  oldBlobs.onsuccess = () => {
    const rawOldPacks = oldPacks.result as PackRecord[];
    const rows = new Map<string, PackRecord>();
    const rawIds = new Set<string>();
    for (const row of rawOldPacks) {
      if (row && typeof row.id === "string") {
        rows.set(row.id, row);
        rawIds.add(row.id);
      }
    }
    const previous = new Map<string, BlobRecord>();
    for (const blob of oldBlobs.result as BlobRecord[]) {
      if (blob && typeof blob.sha256 === "string") previous.set(blob.sha256, blob);
    }

    try {
      const result = change(rows);
      if (result === false) {
        applied = false;
        return;
      }
    } catch (error) {
      threw = true;
      changeError = error;
      try { tx.abort(); } catch { /* Already aborting. */ }
      return;
    }

    const refs = new Map<string, BlobRecord>();
    const contentByPack = new Map<string, Set<BlobRecord>>();
    for (const row of rows.values()) {
      const used = new Set<BlobRecord>();
      contentByPack.set(row.id, used);
      for (const pack of [row.saved, row.draft, row.importing]) {
        if (!pack || !Array.isArray(pack.files)) continue;
        for (const file of pack.files) {
          if (!isValidAsset(file)) continue;
          const hash = file.sha256;
          const existing = previous.get(hash);
          const blob = refs.get(hash) ?? {
            sha256: hash, bytes: file.bytes, refs: [] as string[],
            backend: existing?.backend ?? "cache", contentType: existing?.contentType ?? "application/octet-stream",
          };
          if (!used.has(blob)) blob.refs.push(row.id);
          used.add(blob);
          refs.set(hash, blob);
        }
      }
    }

    const now = Date.now();
    for (const [hash, existing] of previous) {
      if (!refs.has(hash)) {
        // Mark unreferenced blobs with a deletion tombstone instead of deleting
        // metadata before physical Cache/OPFS unlink succeeds (#62).
        blobs.put({
          ...existing,
          refs: [],
          deleting: true,
          unreferencedSince: existing.unreferencedSince ?? now,
        });
        hasTombstones = true;
      }
    }
    for (const blob of refs.values()) blobs.put(blob);
    for (const id of rawIds) if (!rows.has(id)) packs.delete(id);
    for (const row of rows.values()) {
      const used = [...(contentByPack.get(row.id) ?? [])];
      row.totalBytes = used.reduce((n, blob) => n + blob.bytes, 0);
      row.exclusiveBytes = used.reduce((n, blob) => n + (blob.refs.length === 1 ? blob.bytes : 0), 0);
      packs.put(row);
    }
  };

  try {
    await committed(tx);
  } catch (error) {
    if (threw) throw changeError;
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }

  options?.onCommitted?.(applied);

  let pruneErrors: unknown[] = [];
  if (applied && hasTombstones) {
    pruneErrors = await pruneTombstonedBlobsLocked();
    if (pruneErrors.length && options?.throwOnPruneError) {
      if (pruneErrors.length === 1) throw pruneErrors[0];
      throw new AggregateError(pruneErrors, "Failed to delete unreferenced offline content.");
    }
  }
  return { applied, pruneErrors };
}

let migrating: Promise<void> | undefined;
export function migrate(): Promise<void> {
  if (migrating) return migrating;
  const run = withContentLock(async () => {
    await openDB();
    if (typeof globalThis.caches === "undefined" || !(await caches.has(LEGACY))) return;
    const legacy = await caches.open(LEGACY);
    let wroteAny = false;
    const failedKeys = new Set<string>();

    // Migrate legacy records key-by-key and repeat until no unmigrated legacy
    // keys remain. Never delete the whole legacy cache after a one-time snapshot (#78).
    // Notify SW in `finally` so a failure on a later key after an earlier key already
    // committed still invalidates the service worker (#94).
    try {
      for (;;) {
        const keys = (await legacy.keys()).filter(request => !failedKeys.has(request.url));
        if (!keys.length) break;
        let progressed = false;

        for (const request of keys) {
          const response = await legacy.match(request);
          if (!response) continue;

          let rawText: string;
          try {
            rawText = await response.text();
          } catch (error) {
            console.warn("[stint/offline] Failed to read legacy pack entry:", request.url, error);
            failedKeys.add(request.url);
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch (error) {
            console.warn("[stint/offline] Quarantining unreadable legacy pack JSON:", request.url, error);
            parsed = undefined;
          }

          const sanitized = parsed !== undefined ? sanitizePackRecord(parsed) : undefined;
          if (sanitized) {
            const descriptor = sanitized.saved ?? sanitized.draft ?? sanitized.importing;
            const baseId = sanitized.id.replace(/^preview-/, "");
            const id = descriptor?.source === "preview" ? "preview-" + baseId : baseId;
            if (isCanonicalPackId(id)) {
              let inserted = false;
              await updateLocked(packs => {
                // Preserve existing (newer) v2 records without clobbering them.
                if (!packs.has(id)) {
                  packs.set(id, { ...sanitized, id });
                  inserted = true;
                }
              }, {
                onCommitted: (applied) => {
                  if (applied && inserted) wroteAny = true;
                },
              });
            } else {
              console.warn("[stint/offline] Quarantining legacy pack with non-canonical id:", id);
            }
          }

          // Delete ONLY this migrated key, and ONLY if it was not updated concurrently.
          try {
            const latest = await legacy.match(request);
            if (!latest) {
              progressed = true;
              continue;
            }
            const latestText = await latest.text();
            if (latestText !== rawText) {
              progressed = true;
              continue;
            }
            const removed = await legacy.delete(request);
            if (removed) progressed = true;
            else failedKeys.add(request.url);
          } catch (error) {
            console.warn("[stint/offline] Failed to remove migrated legacy key:", request.url, error);
            failedKeys.add(request.url);
          }
        }

        if (!progressed) break;
      }
    } finally {
      if (wroteAny) {
        notifyLibraryChanged("*");
      }
    }
  }).finally(() => {
    if (migrating === run) migrating = undefined;
  });
  migrating = run;
  return run;
}

export async function records(): Promise<PackRecord[]> {
  await migrate();
  const rawRows = await read<unknown[]>((await openDB()).transaction("packs").objectStore("packs").getAll());
  const valid: PackRecord[] = [];
  for (const row of rawRows) {
    const sanitized = sanitizePackRecord(row);
    if (sanitized) valid.push(sanitized);
  }
  return valid;
}

function normalizeCommitOptions(optionsOrSignal?: AbortSignal | CommitOptions): CommitOptions {
  if (!optionsOrSignal) return {};
  if (optionsOrSignal instanceof AbortSignal) return { signal: optionsOrSignal };
  return optionsOrSignal;
}

function tokenMatches(current: PackRecord | undefined, expectedToken: string | null): boolean {
  if (expectedToken === null) return current?.writeToken === undefined;
  return current?.writeToken === expectedToken;
}

/** Atomically read-modify-write a single pack record inside the content lock
 * and IndexedDB transaction. */
export async function mutatePack(
  id: string,
  mutator: (existing: PackRecord | undefined) => PackRecord | undefined,
  options?: CommitOptions,
): Promise<boolean> {
  const opts = options ?? {};
  const run = () => withContentLock(async () => {
    let deletedImported = false;
    let mismatch = false;
    let committedMutation = false;
    try {
      const { applied } = await updateLocked(rows => {
        const existing = rows.get(id);
        if (opts.expectedToken !== undefined && !tokenMatches(existing, opts.expectedToken)) {
          mismatch = true;
          return false;
        }
        const next = mutator(existing ? sanitizePackRecord(existing) : undefined);
        if (next) {
          assertValidPackRecord(id, next);
          rows.set(id, { ...next, updatedAt: Date.now() });
        } else {
          if (isImportedRow(existing)) deletedImported = true;
          rows.delete(id);
        }
        return true;
      }, {
        signal: opts.signal,
        throwOnPruneError: opts.throwOnPruneError,
        onCommitted: (applied) => {
          if (applied) committedMutation = true;
        },
      });

      if (mismatch) {
        if (opts.throwOnMismatch) throw new PackConflictError();
        return false;
      }
      return applied;
    } finally {
      // Always invalidate SW whenever the IndexedDB pack transaction committed,
      // even if post-commit blob pruning throws under throwOnPruneError (#94).
      if (committedMutation) {
        notifyLibraryChanged(id, { deletedImported });
      }
    }
  });
  if (opts.hasMaintenanceLock) return run();
  return withMaintenanceLock("shared", run);
}

export async function commit(
  id: string,
  next?: PackRecord,
  optionsOrSignal?: AbortSignal | CommitOptions,
): Promise<boolean> {
  const opts = normalizeCommitOptions(optionsOrSignal);
  return mutatePack(id, () => next, opts);
}

/** Remove all pack records (v2 + legacy), sweep EVERY key in Cache Storage
 * `stint-content-v1` and EVERY file in OPFS `stint/content` (both tracked and
 * orphaned), and delete `blobs` metadata rows ONLY after physical removal
 * succeeds. Fails loudly if any physical content fails to delete (#62, #74). */
export async function clearAllContent(options?: { hasMaintenanceLock?: boolean }): Promise<void> {
  const run = () => withContentLock(async () => {
    const errors: unknown[] = [];
    const failedHashes = new Set<string>();
    let mutated = false;

    try {
      // 1. Delete any remaining legacy keys without blindly racing on cache deletion.
      if (typeof globalThis.caches !== "undefined" && await caches.has(LEGACY)) {
        try {
          const legacy = await caches.open(LEGACY);
          for (const request of await legacy.keys()) {
            mutated = true;
            try {
              const removed = await legacy.delete(request);
              if (!removed && await legacy.match(request)) {
                errors.push(new Error(`Failed to delete legacy pack ${request.url}.`));
              }
            } catch (error) {
              errors.push(error);
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }

      // 2. Delete all pack rows and tombstone every tracked blob in one transaction.
      const db = await openDB();
      const allBlobs: BlobRecord[] = [];
      const opfsTrackedBlobs = new Set<string>();
      {
        const tx = db.transaction(["packs", "blobs"], "readwrite");
        const packsStore = tx.objectStore("packs");
        const blobsStore = tx.objectStore("blobs");
        const packsReq = packsStore.getAll();
        const blobsReq = blobsStore.getAll();
        blobsReq.onsuccess = () => {
          const now = Date.now();
          if ((packsReq.result as unknown[]).length > 0) mutated = true;
          packsStore.clear();
          for (const blob of blobsReq.result as BlobRecord[]) {
            if (!blob || typeof blob.sha256 !== "string") continue;
            mutated = true;
            allBlobs.push(blob);
            if (blob.backend === "opfs") opfsTrackedBlobs.add(blob.sha256);
            blobsStore.put({
              ...blob,
              refs: [],
              deleting: true,
              unreferencedSince: blob.unreferencedSince ?? now,
            });
          }
        };
        await committed(tx);
      }

      // 3. Sweep EVERY key in Cache Storage `stint-content-v1` (tracked AND orphaned).
      if (typeof globalThis.caches !== "undefined") {
        try {
          const cache = await caches.open(FILES);
          for (const request of await cache.keys()) {
            mutated = true;
            const hash = extractContentHash(request.url);
            try {
              const removed = await cache.delete(request);
              if (!removed && await cache.match(request)) {
                errors.push(new Error(`Failed to delete cached content ${request.url}.`));
                if (hash) failedHashes.add(hash);
              }
            } catch (error) {
              errors.push(error);
              if (hash) failedHashes.add(hash);
            }
          }
        } catch (error) {
          errors.push(error);
          for (const blob of allBlobs) failedHashes.add(blob.sha256);
        }
      }

      // 4. Sweep EVERY file in OPFS `stint/content` (tracked AND orphaned).
      const hasGetDir = typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
      if (hasGetDir) {
        let root: FileSystemDirectoryHandle | undefined;
        try {
          root = await navigator.storage.getDirectory();
        } catch (error) {
          if (opfsTrackedBlobs.size > 0 || !isOpfsUnavailableError(error)) {
            errors.push(error);
            for (const hash of opfsTrackedBlobs) failedHashes.add(hash);
          }
        }
        if (root) {
          let dir: FileSystemDirectoryHandle | undefined;
          try {
            const stint = await root.getDirectoryHandle("stint");
            dir = await stint.getDirectoryHandle("content");
          } catch (error) {
            if (!isNotFoundError(error)) {
              errors.push(error);
              for (const hash of opfsTrackedBlobs) failedHashes.add(hash);
            }
          }
          if (dir) {
            try {
              for await (const name of directoryEntryNames(dir)) {
                mutated = true;
                try {
                  await removeEntrySafe(dir, name);
                } catch (error) {
                  if (!isNotFoundError(error)) {
                    errors.push(error);
                    failedHashes.add(name);
                  }
                }
              }
            } catch (error) {
              errors.push(error);
              for (const hash of opfsTrackedBlobs) failedHashes.add(hash);
            }
          }
        }
      } else if (opfsTrackedBlobs.size > 0) {
        errors.push(new Error("OPFS unavailable to clear stored offline content."));
        for (const hash of opfsTrackedBlobs) failedHashes.add(hash);
      }

      // 5. Remove `blobs` metadata rows ONLY for blobs whose physical deletion succeeded.
      const cleanTx = db.transaction(["packs", "blobs"], "readwrite");
      const packsStore = cleanTx.objectStore("packs");
      const blobsStore = cleanTx.objectStore("blobs");
      const packsReq = packsStore.getAll();
      const blobsReq = blobsStore.getAll();
      blobsReq.onsuccess = () => {
        const referenced = collectReferencedHashes(packsReq.result as PackRecord[]);
        for (const blob of blobsReq.result as BlobRecord[]) {
          if (!blob || typeof blob.sha256 !== "string") continue;
          if (!failedHashes.has(blob.sha256) && !referenced.has(blob.sha256)) {
            blobsStore.delete(blob.sha256);
          }
        }
      };
      await committed(cleanTx);

      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Failed to clear all offline content.");
    } finally {
      if (mutated) {
        notifyLibraryChanged("*", { deletedImported: true });
      }
    }
  });
  if (options?.hasMaintenanceLock) return run();
  return withMaintenanceLock("exclusive", run);
}
