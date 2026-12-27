/**
 * Cross-tab read/write lock with Web Locks primary and localStorage + in-process
 * fallback for environments where `navigator.locks` is unavailable.
 *
 * Lock ordering hierarchy (always acquire outer before inner to prevent deadlocks):
 *   1. `stint-maintenance-v1` (shared for writers, exclusive for Clear All)
 *   2. Resource locks: `stint-pack:<id>`, `stint-content-v1`, `stint-music-v1`,
 *      `stint-prefs-v1`, `stint-launch-v1`
 */

export type LockMode = "exclusive" | "shared";

interface QueueWaiter {
  mode: LockMode;
  grant: () => void;
}

interface LocalState {
  readers: number;
  writer: boolean;
  waiters: QueueWaiter[];
}

const localLocks = new Map<string, LocalState>();

function getLocalState(name: string): LocalState {
  let state = localLocks.get(name);
  if (!state) {
    state = { readers: 0, writer: false, waiters: [] };
    localLocks.set(name, state);
  }
  return state;
}

function drainLocal(name: string, state: LocalState) {
  while (state.waiters.length > 0) {
    const next = state.waiters[0];
    if (next.mode === "exclusive") {
      if (state.writer || state.readers > 0) return;
      state.waiters.shift();
      state.writer = true;
      next.grant();
      return;
    }
    if (state.writer) return;
    state.waiters.shift();
    state.readers++;
    next.grant();
  }
  if (!state.writer && state.readers === 0 && state.waiters.length === 0) {
    localLocks.delete(name);
  }
}

async function withInProcessLock<T>(name: string, mode: LockMode, fn: () => Promise<T> | T): Promise<T> {
  const state = getLocalState(name);
  const canGrant =
    mode === "exclusive"
      ? !state.writer && state.readers === 0 && state.waiters.length === 0
      : !state.writer && state.waiters.length === 0;
  if (canGrant) {
    if (mode === "exclusive") state.writer = true;
    else state.readers++;
  } else {
    await new Promise<void>((resolve) => {
      state.waiters.push({ mode, grant: resolve });
    });
  }
  try {
    return await fn();
  } finally {
    if (mode === "exclusive") state.writer = false;
    else state.readers--;
    drainLocal(name, state);
  }
}

interface StorageLease {
  mode: LockMode;
  owners: Record<string, number>;
}

const LEASE_TTL_MS = 10_000;
const HEARTBEAT_MS = 3_000;
const RETRY_MIN_MS = 12;
const RETRY_MAX_MS = 40;

function getStorage(): Storage | undefined {
  try {
    const s = globalThis.localStorage;
    if (s && typeof s.getItem === "function" && typeof s.setItem === "function" && typeof s.removeItem === "function") {
      return s;
    }
  } catch {
    // Storage access may be restricted in private browsing or worker contexts.
  }
  return undefined;
}

function parseLease(raw: string | null, now: number): StorageLease | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<StorageLease>;
    if ((parsed.mode !== "exclusive" && parsed.mode !== "shared") || !parsed.owners || typeof parsed.owners !== "object") {
      return undefined;
    }
    const owners: Record<string, number> = {};
    for (const [owner, expires] of Object.entries(parsed.owners)) {
      if (typeof expires === "number" && Number.isFinite(expires) && expires > now) {
        owners[owner] = expires;
      }
    }
    if (Object.keys(owners).length === 0) return undefined;
    return { mode: parsed.mode, owners };
  } catch {
    return undefined;
  }
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withStorageLease<T>(storage: Storage, name: string, mode: LockMode, fn: () => Promise<T> | T): Promise<T> {
  const key = `stint:lock:${name}`;
  const owner = randomId();
  const acquired = async (): Promise<boolean> => {
    const now = Date.now();
    const current = parseLease(storage.getItem(key), now);
    if (current) {
      if (mode === "exclusive" || current.mode === "exclusive") return false;
      const next: StorageLease = {
        mode: "shared",
        owners: { ...current.owners, [owner]: now + LEASE_TTL_MS },
      };
      storage.setItem(key, JSON.stringify(next));
      const verify = parseLease(storage.getItem(key), Date.now());
      return Boolean(verify && verify.mode === "shared" && owner in verify.owners);
    }
    const next: StorageLease = {
      mode,
      owners: { [owner]: now + LEASE_TTL_MS },
    };
    storage.setItem(key, JSON.stringify(next));
    // Re-read after a microtask yield to detect racing writers in another tab.
    await Promise.resolve();
    const verify = parseLease(storage.getItem(key), Date.now());
    if (!verify || verify.mode !== mode || !(owner in verify.owners)) return false;
    if (mode === "exclusive" && Object.keys(verify.owners).length !== 1) return false;
    return true;
  };

  while (!(await acquired())) {
    const delay = RETRY_MIN_MS + Math.floor(Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS));
    await sleep(delay);
  }

  const timer = setInterval(() => {
    try {
      const now = Date.now();
      const current = parseLease(storage.getItem(key), now);
      if (current && owner in current.owners) {
        current.owners[owner] = now + LEASE_TTL_MS;
        storage.setItem(key, JSON.stringify(current));
      }
    } catch {
      // Best-effort heartbeat renewal.
    }
  }, HEARTBEAT_MS);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      const current = parseLease(storage.getItem(key), Date.now());
      if (current && owner in current.owners) {
        delete current.owners[owner];
        if (Object.keys(current.owners).length === 0) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(current));
      }
    } catch {
      // Ignore cleanup errors on restricted storage.
    }
  }
}

export async function withCrossTabLock<T>(
  name: string,
  fn: () => Promise<T> | T,
  options?: { mode?: LockMode },
): Promise<T> {
  const mode: LockMode = options?.mode ?? "exclusive";
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(name, { mode }, () => fn()) as Promise<T>;
  }
  return withInProcessLock(name, mode, () => {
    const storage = getStorage();
    return storage ? withStorageLease(storage, name, mode, fn) : fn();
  });
}

export const MAINTENANCE_LOCK = "stint-maintenance-v1";
export const CONTENT_LOCK = "stint-content-v1";
export const MUSIC_LOCK = "stint-music-v1";
export const PREFS_LOCK = "stint-prefs-v1";
export const LAUNCH_LOCK = "stint-launch-v1";

export function withMaintenanceLock<T>(mode: LockMode, fn: () => Promise<T> | T): Promise<T> {
  return withCrossTabLock(MAINTENANCE_LOCK, fn, { mode });
}

export function withCircuitLock<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
  return withCrossTabLock(`stint-pack:${id}`, fn, { mode: "exclusive" });
}

export function withContentLock<T>(fn: () => Promise<T> | T): Promise<T> {
  return withCrossTabLock(CONTENT_LOCK, fn, { mode: "exclusive" });
}

export function withMusicLock<T>(fn: () => Promise<T> | T): Promise<T> {
  return withCrossTabLock(MUSIC_LOCK, fn, { mode: "exclusive" });
}
