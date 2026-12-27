import { cleanupRoot, openDB, committed, read } from "../offline/db";
import { withMaintenanceLock, withMusicLock } from "../offline/lock";

export const MAX_MUSIC_BYTES = 50_000_000;
export const MAX_MUSIC_DURATION_SECONDS = 3600;

export class MusicLimitError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "MusicLimitError";
  }
}

export const invalidMusic = (file: string) =>
  "Stint can't play “" + file + "”. Choose an unprotected audio file such as M4A, MP3 or WAV.";

export const musicTooLarge = (file: string) =>
  "“" + file + "” is too large. Choose an audio file up to " + Math.round(MAX_MUSIC_BYTES / 1_000_000) + " MB.";

export const musicTooLong = (file: string) =>
  "“" + file + "” is too long. Choose an audio file up to " + Math.round(MAX_MUSIC_DURATION_SECONDS / 60) + " minutes.";

export function validMusicSize(size: number): boolean {
  return Number.isFinite(size) && size > 0 && size <= MAX_MUSIC_BYTES;
}

export function validMusicDuration(duration: number): boolean {
  return Number.isFinite(duration) && duration > 0 && duration <= MAX_MUSIC_DURATION_SECONDS;
}

export function musicFileError(file: Pick<File, "name" | "size">): string | undefined {
  if (!Number.isFinite(file.size) || file.size <= 0) return invalidMusic(file.name);
  if (file.size > MAX_MUSIC_BYTES) return musicTooLarge(file.name);
  return undefined;
}

export function musicDurationError(duration: number, name: string): string | undefined {
  if (!Number.isFinite(duration) || duration <= 0) return invalidMusic(name);
  if (duration > MAX_MUSIC_DURATION_SECONDS) return musicTooLong(name);
  return undefined;
}

export interface Track {
  slot: "music";
  name: string;
  mimeType: string;
  bytes: ArrayBuffer;
  modified?: number;
  revision?: number;
}

export interface StoreOptions {
  /** Abort without writing if the persisted revision has advanced since capture. */
  expectedRevision?: number;
}

interface StoredRecord extends Track {
  revision?: number;
  deleted?: boolean;
}

type Backend = "idb" | "opfs" | "none";

interface Authority {
  revision: number;
  backend: Backend;
}

type BackendProbe =
  | { status: "present"; record: StoredRecord }
  | { status: "absent" }
  | { status: "unavailable"; error?: unknown }
  | { status: "error"; error: unknown };

type RevisionProbe =
  | { status: "present"; revision: number; deleted: boolean }
  | { status: "corrupt"; error: Error }
  | { status: "absent" }
  | { status: "unavailable"; error?: unknown }
  | { status: "error"; error: unknown };

interface RevisionSnapshot {
  db: RevisionProbe;
  file: RevisionProbe;
  persisted: Authority | undefined;
  authority: Authority | undefined;
  highest: number;
}

interface ParsedFileHeader {
  name: string;
  mimeType: string;
  size: number;
  modified: number;
  revision?: number;
  deleted?: boolean;
  headerEnd: number;
  payloadSize: number;
}

const fileName = "stint-music-v1";
const maxHeader = 65536;
const AUTHORITY_KEY = "stint:music-authority-v1";

let memoryRevision = 0;
let memoryAuthority: Authority | undefined;
let opfsKnownActive = false;

function isNotFoundError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: unknown }).name === "NotFoundError",
  );
}

function isOpfsUnavailableError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "UnknownError" || error.name === "SecurityError" || error.name === "NotAllowedError")
  );
}

function hasOpfsApi(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

function getStorage(): Storage | undefined {
  try {
    const s = globalThis.localStorage;
    if (s && typeof s.getItem === "function" && typeof s.setItem === "function") return s;
  } catch {
    // Storage access may be restricted in private browsing or workers.
  }
  return undefined;
}

function readPersistedAuthority(): Authority | undefined {
  const storage = getStorage();
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(AUTHORITY_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<Authority>;
    if (
      typeof parsed.revision === "number" &&
      Number.isSafeInteger(parsed.revision) &&
      parsed.revision >= 0 &&
      (parsed.backend === "idb" || parsed.backend === "opfs" || parsed.backend === "none")
    ) {
      return { revision: parsed.revision, backend: parsed.backend };
    }
  } catch {
    // Ignore malformed or restricted storage.
  }
  return undefined;
}

function shouldOverwriteAuthority(current: Authority | undefined, next: Authority): boolean {
  if (!current) return true;
  if (next.revision > current.revision) return true;
  if (next.revision < current.revision) return false;
  // At equal revision (e.g. legacy revision 0), never downgrade OPFS authority.
  return current.backend !== "opfs" || next.backend === "opfs";
}

function mergeAuthority(persisted: Authority | undefined, memory: Authority | undefined): Authority | undefined {
  if (persisted && memory) {
    if (persisted.revision !== memory.revision) {
      return persisted.revision > memory.revision ? persisted : memory;
    }
    if (persisted.backend === "opfs" || memory.backend === "opfs") {
      return { revision: persisted.revision, backend: "opfs" };
    }
    return persisted;
  }
  return persisted ?? memory;
}

function saveAuthority(next: Authority) {
  const persisted = readPersistedAuthority();
  if (shouldOverwriteAuthority(persisted, next)) {
    const storage = getStorage();
    if (storage) {
      try {
        storage.setItem(AUTHORITY_KEY, JSON.stringify(next));
      } catch {
        // Best-effort cross-tab authority persistence.
      }
    }
  }
  if (shouldOverwriteAuthority(memoryAuthority, next)) {
    memoryAuthority = next;
  }
}

function recordRevision(record: StoredRecord): number {
  return typeof record.revision === "number" && Number.isSafeInteger(record.revision) && record.revision > 0
    ? record.revision
    : 0;
}

function parseDatabaseRecord(raw: unknown): StoredRecord | { error: Error } {
  if (!raw || typeof raw !== "object") return { error: new Error("Stored music record is corrupt.") };
  const row = raw as Record<string, unknown>;
  const { slot, name, mimeType, bytes, modified, revision, deleted } = row;
  if (
    slot !== "music" ||
    typeof name !== "string" ||
    typeof mimeType !== "string" ||
    !(bytes instanceof ArrayBuffer) ||
    (modified !== undefined && (typeof modified !== "number" || !Number.isFinite(modified))) ||
    (revision !== undefined && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)) ||
    (deleted !== undefined && typeof deleted !== "boolean")
  ) {
    return { error: new Error("Stored music record is invalid.") };
  }
  if (deleted === true) {
    return {
      slot: "music",
      name: "",
      mimeType: "",
      bytes: new ArrayBuffer(0),
      modified: typeof modified === "number" ? modified : 0,
      revision: typeof revision === "number" ? revision : 0,
      deleted: true,
    };
  }
  if (!validMusicSize(bytes.byteLength)) {
    return {
      error: new MusicLimitError(bytes.byteLength > MAX_MUSIC_BYTES ? musicTooLarge(name) : invalidMusic(name)),
    };
  }
  return {
    slot: "music",
    name,
    mimeType,
    bytes,
    modified: typeof modified === "number" ? modified : undefined,
    revision: typeof revision === "number" ? revision : undefined,
  };
}

async function probeDatabase(): Promise<BackendProbe> {
  if (typeof indexedDB === "undefined") return { status: "unavailable" };
  try {
    const db = await openDB();
    const raw = await read(db.transaction("custom_audio").objectStore("custom_audio").get("music"));
    if (raw === undefined) return { status: "absent" };
    const parsed = parseDatabaseRecord(raw);
    if ("error" in parsed) return { status: "error", error: parsed.error };
    return { status: "present", record: parsed };
  } catch (error) {
    return { status: "error", error };
  }
}

async function probeDatabaseRevision(): Promise<RevisionProbe> {
  if (typeof indexedDB === "undefined") return { status: "unavailable" };
  try {
    const db = await openDB();
    const raw = await read(db.transaction("custom_audio").objectStore("custom_audio").get("music"));
    if (raw === undefined) return { status: "absent" };
    if (!raw || typeof raw !== "object") {
      return { status: "corrupt", error: new Error("Stored music record is corrupt.") };
    }
    const row = raw as Record<string, unknown>;
    const rev = row.revision;
    if (rev !== undefined && (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)) {
      return { status: "corrupt", error: new Error("Stored music record revision is invalid.") };
    }
    return {
      status: "present",
      revision: typeof rev === "number" ? rev : 0,
      deleted: row.deleted === true,
    };
  } catch (error) {
    return { status: "error", error };
  }
}

async function updateDatabase(record: StoredRecord) {
  const tx = (await openDB()).transaction("custom_audio", "readwrite");
  tx.objectStore("custom_audio").put(record);
  await committed(tx);
}

async function deleteDatabase() {
  const tx = (await openDB()).transaction("custom_audio", "readwrite");
  tx.objectStore("custom_audio").delete("music");
  await committed(tx);
}

async function parseFileHeader(file: Blob): Promise<ParsedFileHeader | { error: Error }> {
  if (file.size < 5) return { error: new Error("Stored music file is corrupt.") };
  const length = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  if (!length || length > maxHeader || 4 + length > file.size) {
    return { error: new Error("Stored music header is corrupt.") };
  }
  const headerText = await file.slice(4, 4 + length).text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(headerText) as Record<string, unknown>;
  } catch {
    return { error: new Error("Stored music header is corrupt.") };
  }
  const { name, mimeType, size, modified, revision, deleted } = parsed;
  const headerEnd = 4 + length;
  const payloadSize = file.size - headerEnd;
  if (
    typeof name !== "string" ||
    typeof mimeType !== "string" ||
    size !== payloadSize ||
    (modified !== undefined && (typeof modified !== "number" || !Number.isFinite(modified))) ||
    (revision !== undefined && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)) ||
    (deleted !== undefined && typeof deleted !== "boolean")
  ) {
    return { error: new Error("Stored music metadata is invalid.") };
  }
  return {
    name,
    mimeType,
    size,
    modified: typeof modified === "number" ? modified : 0,
    revision: typeof revision === "number" ? revision : undefined,
    deleted: deleted === true ? true : undefined,
    headerEnd,
    payloadSize,
  };
}

/** A single OPFS file keeps the filename, content type, revision and bytes atomic.
 * The fixed slot never derives a filesystem path from an uploaded name. */
async function probeFile(): Promise<BackendProbe> {
  if (!hasOpfsApi()) return { status: "unavailable" };
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    if (isOpfsUnavailableError(error)) return { status: "unavailable", error };
    return { status: "error", error };
  }
  let handle: FileSystemFileHandle;
  try {
    handle = await root.getFileHandle(fileName);
  } catch (error) {
    if (isNotFoundError(error)) return { status: "absent" };
    return { status: "error", error };
  }
  try {
    const file = await handle.getFile();
    const header = await parseFileHeader(file);
    if ("error" in header) return { status: "error", error: header.error };
    if (header.deleted) {
      return {
        status: "present",
        record: {
          slot: "music",
          name: "",
          mimeType: "",
          bytes: new ArrayBuffer(0),
          modified: header.modified,
          revision: header.revision ?? 0,
          deleted: true,
        },
      };
    }
    if (!validMusicSize(header.payloadSize)) {
      return {
        status: "error",
        error: new MusicLimitError(
          header.payloadSize > MAX_MUSIC_BYTES ? musicTooLarge(header.name) : invalidMusic(header.name),
        ),
      };
    }
    const bytes = await file.slice(header.headerEnd).arrayBuffer();
    if (bytes.byteLength !== header.payloadSize || !validMusicSize(bytes.byteLength)) {
      return { status: "error", error: new Error("Stored music payload size mismatch.") };
    }
    return {
      status: "present",
      record: {
        slot: "music",
        name: header.name,
        mimeType: header.mimeType,
        modified: header.modified,
        revision: header.revision,
        bytes,
      },
    };
  } catch (error) {
    return { status: "error", error };
  }
}

async function probeFileRevision(): Promise<RevisionProbe> {
  if (!hasOpfsApi()) return { status: "unavailable" };
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    if (isOpfsUnavailableError(error)) return { status: "unavailable", error };
    return { status: "error", error };
  }
  let handle: FileSystemFileHandle;
  try {
    handle = await root.getFileHandle(fileName);
  } catch (error) {
    if (isNotFoundError(error)) return { status: "absent" };
    return { status: "error", error };
  }
  try {
    const file = await handle.getFile();
    const header = await parseFileHeader(file);
    if ("error" in header) return { status: "corrupt", error: header.error };
    return {
      status: "present",
      revision: header.revision ?? 0,
      deleted: header.deleted === true,
    };
  } catch (error) {
    return { status: "error", error };
  }
}

async function updateFile(track: StoredRecord) {
  const { name, mimeType, modified, revision, bytes } = track;
  const header = new TextEncoder().encode(
    JSON.stringify({ name, mimeType, modified, revision, size: bytes.byteLength }),
  );
  if (header.byteLength > maxHeader) throw Error("The music filename is too long.");
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, header.byteLength);
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(fileName, { create: true });
  const writer = await handle.createWritable();
  try {
    await writer.write(new Blob([length.buffer, header, bytes]));
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

export async function clearMusicFile() {
  const root = await cleanupRoot();
  if (!root) return;
  try {
    await root.removeEntry(fileName);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
}

function pickNewer(db: StoredRecord, file: StoredRecord): { record: StoredRecord; backend: "idb" | "opfs" } {
  const dbRev = recordRevision(db);
  const fileRev = recordRevision(file);
  if (fileRev !== dbRev) {
    return fileRev > dbRev ? { record: file, backend: "opfs" } : { record: db, backend: "idb" };
  }
  if (Boolean(file.deleted) !== Boolean(db.deleted)) {
    return file.deleted ? { record: file, backend: "opfs" } : { record: db, backend: "idb" };
  }
  const dbMod = db.modified ?? 0;
  const fileMod = file.modified ?? 0;
  if (fileMod !== dbMod) {
    return fileMod > dbMod ? { record: file, backend: "opfs" } : { record: db, backend: "idb" };
  }
  return { record: db, backend: "idb" };
}

async function clearSecondaryOpfsFile(strictOpfs: boolean): Promise<void> {
  if (!hasOpfsApi()) return;
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    if (!strictOpfs && isOpfsUnavailableError(error)) return;
    opfsKnownActive = true;
    throw error;
  }
  try {
    await root.removeEntry(fileName);
  } catch (error) {
    if (isNotFoundError(error)) return;
    opfsKnownActive = true;
    throw error;
  }
}

async function probeRevisions(): Promise<RevisionSnapshot> {
  const [db, file] = await Promise.all([probeDatabaseRevision(), probeFileRevision()]);
  const persisted = readPersistedAuthority();
  const authority = mergeAuthority(persisted, memoryAuthority);

  if (file.status === "absent") {
    opfsKnownActive = false;
  } else if ((file.status === "present" && !file.deleted) || file.status === "corrupt") {
    opfsKnownActive = true;
  }

  const dbRev = db.status === "present" ? db.revision : 0;
  const fileRev = file.status === "present" ? file.revision : 0;
  const highest = Math.max(
    dbRev,
    fileRev,
    persisted?.revision ?? 0,
    memoryAuthority?.revision ?? 0,
    memoryRevision,
  );
  return { db, file, persisted, authority, highest };
}

function resolveRevisionOrThrow(snapshot: RevisionSnapshot): number {
  const { db, file, authority, highest } = snapshot;
  if (db.status === "error") throw db.error;
  if (file.status === "error") throw file.error;
  if (
    file.status === "unavailable" &&
    file.error &&
    (typeof indexedDB === "undefined" || opfsKnownActive || authority?.backend === "opfs")
  ) {
    throw file.error;
  }
  memoryRevision = highest;
  return highest;
}

async function readRevisionLocked(): Promise<number> {
  return resolveRevisionOrThrow(await probeRevisions());
}

async function readStoredLocked(): Promise<Track | undefined> {
  const [db, file] = await Promise.all([probeDatabase(), probeFile()]);

  // Fail closed on unexpected backend errors so an unavailable backend can never
  // make a known older copy authoritative (#100).
  if (db.status === "error") throw db.error;
  if (file.status === "error") throw file.error;

  const persisted = readPersistedAuthority();
  const authority = mergeAuthority(persisted, memoryAuthority);

  // If OPFS getDirectory() failed with a WebKit-private-mode error, verify OPFS
  // is not known to hold a same-or-newer revision before falling back to IndexedDB (#100).
  if (file.status === "unavailable" && file.error) {
    const dbRev = db.status === "present" ? recordRevision(db.record) : 0;
    const opfsExpected =
      opfsKnownActive ||
      (authority?.backend === "opfs" && (db.status !== "present" || authority.revision >= dbRev));
    if (opfsExpected) throw file.error;
  }

  let winner: { record: StoredRecord; backend: "idb" | "opfs" } | undefined;
  if (db.status === "present" && file.status === "present") {
    winner = pickNewer(db.record, file.record);
  } else if (db.status === "present") {
    winner = { record: db.record, backend: "idb" };
  } else if (file.status === "present") {
    winner = { record: file.record, backend: "opfs" };
  }

  if (file.status === "absent") {
    opfsKnownActive = false;
  } else if (file.status === "present" && !file.record.deleted) {
    opfsKnownActive = true;
  }

  if (!winner) return undefined;

  const winRev = recordRevision(winner.record);
  if (winRev > memoryRevision) memoryRevision = winRev;

  // A merged authority (cross-tab localStorage or in-memory) with a strictly higher
  // revision — or an OPFS authority at a same-or-higher revision than an IDB winner —
  // proves the remaining record is stale (e.g. a newer backend copy was evicted or cleared) (#100).
  if (
    authority &&
    (authority.revision > winRev ||
      (authority.backend === "opfs" && winner.backend === "idb" && authority.revision >= winRev))
  ) {
    return undefined;
  }

  if (winner.record.deleted) {
    if (winRev > 0) saveAuthority({ revision: winRev, backend: "none" });
    return undefined;
  }

  // Always persist authority when OPFS wins, including legacy winRev === 0 records (#99, #100).
  if (winRev > 0 || winner.backend === "opfs") {
    saveAuthority({ revision: winRev, backend: winner.backend });
  }
  const { deleted: _deleted, ...track } = winner.record;
  return track;
}

async function clearLocked(): Promise<void> {
  const { db: dbBefore, file: fileBefore, authority, highest } = await probeRevisions();
  if (dbBefore.status === "error") throw dbBefore.error;
  if (fileBefore.status === "error") throw fileBefore.error;

  const idbOnlyEvidence =
    typeof indexedDB !== "undefined" &&
    !opfsKnownActive &&
    authority?.backend !== "opfs" &&
    (
      (dbBefore.status === "present" && !dbBefore.deleted) ||
      (dbBefore.status === "present" && dbBefore.deleted && (authority?.backend === "idb" || authority?.backend === "none"))
    );
  const strictOpfs = !idbOnlyEvidence;

  // Fail closed when OPFS cannot be verified and we do not have positive evidence of
  // an IndexedDB-only WebKit private mode session (#99).
  if (fileBefore.status === "unavailable" && fileBefore.error && strictOpfs) {
    throw fileBefore.error;
  }

  const revision = highest + 1;
  const tombstone: StoredRecord = {
    slot: "music",
    name: "",
    mimeType: "",
    bytes: new ArrayBuffer(0),
    modified: 0,
    revision,
    deleted: true,
  };

  let dbError: unknown;
  if (typeof indexedDB !== "undefined") {
    try {
      await updateDatabase(tombstone);
    } catch (error) {
      // If quota prevents writing a tombstone, fall back to deleting the slot.
      try {
        await deleteDatabase();
      } catch {
        dbError = error;
      }
    }
  }

  let fileError: unknown;
  let fileCleared = false;

  if (!hasOpfsApi()) {
    fileCleared = true;
  } else {
    let root: FileSystemDirectoryHandle | undefined;
    try {
      root = await navigator.storage.getDirectory();
    } catch (error) {
      if (!strictOpfs && isOpfsUnavailableError(error)) {
        fileCleared = true;
      } else {
        fileError = error;
      }
    }
    if (root) {
      try {
        await root.removeEntry(fileName);
        fileCleared = true;
      } catch (error) {
        if (isNotFoundError(error)) {
          fileCleared = true;
        } else {
          fileError = error;
        }
      }
    }
  }

  if (fileCleared) opfsKnownActive = false;
  if (fileError !== undefined) opfsKnownActive = true;

  // Advance monotonic revision so any earlier in-flight music write aborts (#97).
  memoryRevision = revision;

  if (dbError !== undefined || fileError !== undefined) {
    const retainedBackend: Backend = fileError !== undefined ? "opfs" : "idb";
    saveAuthority({ revision, backend: retainedBackend });
    throw fileError ?? dbError;
  }

  // Confirm neither backend retains an active track before reporting success (#99).
  if (typeof indexedDB !== "undefined") {
    const verifyDb = await probeDatabase();
    if (verifyDb.status === "error") {
      saveAuthority({ revision, backend: "idb" });
      throw verifyDb.error;
    }
    if (verifyDb.status === "present" && !verifyDb.record.deleted) {
      saveAuthority({ revision, backend: "idb" });
      throw new Error("Custom music could not be removed from IndexedDB.");
    }
  }
  if (hasOpfsApi()) {
    const verifyFile = await probeFile();
    if (verifyFile.status === "error") {
      opfsKnownActive = true;
      saveAuthority({ revision, backend: "opfs" });
      throw verifyFile.error;
    }
    if (verifyFile.status === "unavailable" && verifyFile.error && strictOpfs) {
      opfsKnownActive = true;
      saveAuthority({ revision, backend: "opfs" });
      throw verifyFile.error;
    }
    if (verifyFile.status === "present" && !verifyFile.record.deleted) {
      opfsKnownActive = true;
      saveAuthority({ revision, backend: "opfs" });
      throw new Error("Custom music could not be removed from storage.");
    }
  }

  saveAuthority({ revision, backend: "none" });
}

async function writeLocked(track: Track, expectedRevision?: number): Promise<boolean> {
  const snapshot = await probeRevisions();
  const current = resolveRevisionOrThrow(snapshot);
  if (expectedRevision !== undefined && current !== expectedRevision) {
    return false;
  }
  const revision = current + 1;
  const record: StoredRecord = {
    slot: "music",
    name: track.name,
    mimeType: track.mimeType,
    bytes: track.bytes,
    modified: Date.now(),
    revision,
  };
  const strictOpfsCleanup =
    opfsKnownActive ||
    snapshot.authority?.backend === "opfs" ||
    snapshot.file.status === "present" ||
    snapshot.file.status === "corrupt";

  if (typeof indexedDB !== "undefined") {
    let dbCommitted = false;
    try {
      await updateDatabase(record);
      dbCommitted = true;
    } catch (error) {
      if (!hasOpfsApi()) throw error;
    }
    if (dbCommitted) {
      memoryRevision = revision;
      saveAuthority({ revision, backend: "idb" });
      // Keep the last good file until IndexedDB commits its replacement.
      // Propagate unexpected OPFS cleanup errors instead of swallowing them (#96).
      await clearSecondaryOpfsFile(strictOpfsCleanup);
      opfsKnownActive = false;
      return true;
    }
  } else if (!hasOpfsApi()) {
    throw new Error("Offline music storage is unavailable.");
  }

  await updateFile(record);
  memoryRevision = revision;
  opfsKnownActive = true;
  saveAuthority({ revision, backend: "opfs" });
  if (typeof indexedDB !== "undefined") {
    if (snapshot.db.status === "corrupt") {
      await deleteDatabase();
    } else {
      await deleteDatabase().catch(() => {});
    }
  }
  return true;
}

export function currentMusicRevision(): Promise<number> {
  return withMaintenanceLock("shared", () => withMusicLock(() => readRevisionLocked()));
}

export function stored(): Promise<Track | undefined> {
  return withMaintenanceLock("shared", () => withMusicLock(() => readStoredLocked()));
}

export async function clearMusicStorage(options?: { hasMaintenanceLock?: boolean }): Promise<void> {
  const run = () => withMusicLock(() => clearLocked());
  if (options?.hasMaintenanceLock) return run();
  return withMaintenanceLock("shared", run);
}

export async function store(value?: Track, options?: StoreOptions): Promise<boolean> {
  if (value !== undefined) {
    if (!(value.bytes instanceof ArrayBuffer) || !value.bytes.byteLength) {
      throw new MusicLimitError(invalidMusic(value.name));
    }
    if (value.bytes.byteLength > MAX_MUSIC_BYTES) {
      throw new MusicLimitError(musicTooLarge(value.name));
    }
  }
  return withMaintenanceLock("shared", () =>
    withMusicLock(async () => {
      if (!value) {
        if (options?.expectedRevision !== undefined) {
          const current = await readRevisionLocked();
          if (current !== options.expectedRevision) return false;
        }
        await clearLocked();
        return true;
      }
      return writeLocked(value, options?.expectedRevision);
    }),
  );
}
