import { openCache, saveCache, invalidateCache } from "../offline/db";
import { decode, type Endpoint, type Row } from "./schema";
import { audioLimit, audioURL, bounded, jsonLimit } from "./limits";

export const embargoError =
  "This race is not available as a free historical replay yet. Try again at least 30 minutes after the session ends.";
export const busyError = "OpenF1 is busy. Retry the download to continue from the data already downloaded.";
type Query = Record<string, string>;
const source = "https://api.openf1.org/v1/";
function search(query: Query) {
  const params = new URLSearchParams(query);
  params.sort();
  return params.toString();
}
function sleep(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
}
const defaults = {
  fetch: (url: string, init: RequestInit) => fetch(url, init),
  sleep,
  now: Date.now,
  read: openCache,
  write: saveCache,
  remove: invalidateCache,
  proxy: "/stint/api/openf1",
};

export class OpenF1Client {
  private next = 0;
  private refresh = new Set<string>();
  private serial: Promise<unknown> = Promise.resolve();
  private io: typeof defaults;
  constructor(
    readonly signal: AbortSignal,
    options: Partial<typeof defaults> = {},
  ) {
    this.io = { ...defaults, ...options };
  }
  invalidate(endpoint: Endpoint, query: Query) {
    const key = source + endpoint + "?" + search(query);
    this.refresh.add(key);
    return this.io.remove(key).catch(() => {});
  }
  private async request(url: string, audio: boolean, refresh = false, maxBytes?: number) {
    const { now, fetch, sleep } = this.io,
      baseLimit = audio ? audioLimit : jsonLimit,
      limit = maxBytes == null ? baseLimit : Math.min(baseLimit, maxBytes);
    if (limit <= 0) throw RangeError("OpenF1 response exceeds size limit.");
    const attempts = audio ? 2 : 4;
    for (let attempt = 0; attempt < attempts; attempt++) {
      this.signal.throwIfAborted();
      if (!audio) {
        const slot = Math.max(now(), this.next);
        this.next = slot + 2100;
        if (slot > now()) await sleep(slot - now(), this.signal);
      }
      const retry = 5000 * 2 ** attempt;
      let response: Response, body: ArrayBuffer;
      try {
        response = await fetch(url, {
          cache: "no-store",
          credentials: "omit",
          headers: refresh ? { "x-stint-refresh": "1" } : undefined,
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(120000)]),
        });
        if (Number(response.headers.get("content-length")) > limit || response.status === 413) {
          await response.body?.cancel();
          throw RangeError("OpenF1 response exceeds size limit.");
        }
        body = response.body ? await new Response(bounded(response.body, limit)).arrayBuffer() : new ArrayBuffer(0);
      } catch (error) {
        this.signal.throwIfAborted();
        if (error instanceof RangeError || attempt + 1 === attempts) throw error;
        await sleep(retry, this.signal);
        continue;
      }
      this.signal.throwIfAborted();
      if (response.status === 429 || response.status >= 500) {
        if (attempt + 1 === attempts) throw Error(busyError);
        const header = response.headers.get("retry-after")?.trim();
        const delay = header && Number.isFinite(+header) ? Math.max(0, +header * 1000) : retry;
        if (audio) await sleep(delay, this.signal);
        else this.next = Math.max(this.next, now() + delay);
        continue;
      }
      if (response.status === 401 || response.status === 403) throw Error(embargoError);
      if (!audio && response.status === 404) {
        const json = await new Response(body).json().catch(() => null);
        if (json?.detail === "No results found.") return new TextEncoder().encode("[]").buffer;
      }
      if (!response.ok || !body.byteLength) throw Error("OpenF1 returned no data (HTTP " + response.status + ").");
      return body;
    }
    throw Error(busyError);
  }
  get(endpoint: Endpoint, query: Query) {
    // Serialize the whole operation so a Retry-After also delays concurrent calls.
    const pending = this.serial.then(async () => {
      this.signal.throwIfAborted();
      const params = search(query),
        key = source + endpoint + "?" + params;
      const parse = (data: ArrayBuffer) => {
        const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
        const rows = decode(endpoint, raw);
        if (
          (query.session_key || query.driver_number) &&
          raw.some((item: unknown) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return true;
            const record = item as Record<string, unknown>;
            return (
              (query.session_key &&
                (!Number.isSafeInteger(record.session_key) || String(record.session_key) !== query.session_key)) ||
              (query.driver_number &&
                (!Number.isSafeInteger(record.driver_number) || String(record.driver_number) !== query.driver_number))
            );
          })
        )
          throw Error("OpenF1 returned data for another session or driver.");
        if (
          rows.some(
            (row) =>
              (query.session_key &&
                (!Number.isSafeInteger(row.sessionKey) || String(row.sessionKey) !== query.session_key)) ||
              (query.driver_number &&
                (!Number.isSafeInteger(row.driverNumber) || String(row.driverNumber) !== query.driver_number)),
          )
        )
          throw Error("OpenF1 returned data for another session or driver.");
        return rows;
      };
      if (query.session_key) {
        const cached = await this.io.read(key).catch(() => undefined);
        this.signal.throwIfAborted();
        if (cached && cached.byteLength <= jsonLimit) {
          try {
            const rows = parse(cached);
            if (rows.length) return rows;
          } catch {
            /* refresh below */
          }
          await this.invalidate(endpoint, query);
        }
      }
      const url = this.io.proxy ? this.io.proxy + "?endpoint=" + endpoint + "&" + params : key;
      const refreshed = this.refresh.has(key);
      let bytes = await this.request(url, false, refreshed);
      let rows: Row[];
      try {
        rows = parse(bytes);
      } catch (error) {
        if (refreshed) throw error;
        await this.invalidate(endpoint, query);
        if (!this.io.proxy) throw error;
        bytes = await this.request(url, false, true);
        rows = parse(bytes);
      }
      this.refresh.delete(key);
      if (rows.length && query.session_key) await this.io.write(key, bytes).catch(() => {});
      this.signal.throwIfAborted();
      return rows;
    });
    this.serial = pending.catch(() => {});
    return pending;
  }
  async binary(raw: string, maxBytes = audioLimit) {
    this.signal.throwIfAborted();
    const limit = Math.min(audioLimit, maxBytes);
    if (limit <= 0) throw RangeError("OpenF1 response exceeds size limit.");
    const key = audioURL(raw);
    const cached = await this.io.read(key).catch(() => undefined);
    this.signal.throwIfAborted();
    if (cached?.byteLength) {
      if (cached.byteLength <= limit) return cached;
      throw RangeError("OpenF1 response exceeds size limit.");
    }
    const bytes = await this.request(
      this.io.proxy ? this.io.proxy + "?audio=" + encodeURIComponent(key) : key,
      true,
      false,
      limit,
    );
    await this.io.write(key, bytes).catch(() => {});
    this.signal.throwIfAborted();
    return bytes;
  }
}
