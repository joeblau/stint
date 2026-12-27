import { decode, endpoints, type Endpoint } from "./schema";
import { audioLimit, audioURL, bounded, jsonLimit } from "./limits";

type Context = { waitUntil(task: Promise<unknown>): void };
/** Direct worker handler keeps large streams out of Next's response buffering.
 * Only completely validated canonical historical payloads are shared at the edge. */
export async function proxy(request: Request, context?: Context) {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const { origin, searchParams: query } = new URL(request.url);
  if (
    (request.headers.has("origin") && request.headers.get("origin") !== origin) ||
    request.headers.get("sec-fetch-site") === "cross-site"
  )
    return new Response(null, { status: 403 });
  const audio = query.get("audio");
  const limit = audio ? audioLimit : jsonLimit;
  let url: string;
  let endpoint: Endpoint | undefined;
  let sessionKey: string | null = null;
  let driverNumber: string | null = null;
  let historical = false;
  try {
    if (audio && query.size === 1) url = audioURL(audio);
    else {
      endpoint = query.get("endpoint") as Endpoint;
      query.delete("endpoint");
      if (
        !endpoints.includes(endpoint) ||
        !query.size ||
        [...query].some(
          ([key, value]) =>
            query.getAll(key).length !== 1 ||
            !(
              (key === "session_name" && value === "Race") ||
              (/^(session_key|driver_number|year)$/.test(key) && /^\d{1,10}$/.test(value))
            ),
        )
      )
        throw Error();
      sessionKey = query.get("session_key");
      driverNumber = query.get("driver_number");
      historical = query.has("session_key") && endpoint !== "sessions";
      if (endpoint === "sessions" ? !query.has("year") : !historical) throw Error();
      query.sort();
      url = "https://api.openf1.org/v1/" + endpoint + "?" + query;
    }
  } catch {
    return new Response(null, { status: 400 });
  }
  const cache =
    historical && context ? (globalThis.caches as CacheStorage & { default?: Cache })?.default : undefined;
  const key = new Request(origin + "/stint/api/openf1?" + new URLSearchParams({ source: url }));
  if (cache) {
    if (request.headers.has("x-stint-refresh")) {
      await cache.delete(key).catch(() => {});
    } else {
      const hit = await cache.match(key).catch(() => undefined);
      if (hit) return hit;
    }
  }
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120000)]),
    });
  } catch {
    return new Response(null, { status: 502 });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return new Response(null, { status: 502 });
  }
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    return new Response(null, { status: 413 });
  }
  const type = response.headers.get("content-type") ?? "";
  const stream = response.body && bounded(response.body, limit);
  let body: BodyInit | null = stream;
  let cacheable = false;
  if (stream && historical && endpoint && response.ok && type.startsWith("application/json")) {
    // Buffer and validate the complete response body before allowing edge
    // caching so truncated JSON, empty decodes, or mismatched rows are never shared.
    let bytes: ArrayBuffer;
    try {
      bytes = await new Response(stream).arrayBuffer();
    } catch (error) {
      return new Response(null, { status: error instanceof RangeError ? 413 : 502 });
    }
    body = bytes;
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      const rows = decode(endpoint, parsed);
      const matchesScope =
        Array.isArray(parsed) &&
        parsed.every((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return false;
          const record = item as Record<string, unknown>;
          if (sessionKey && (!Number.isSafeInteger(record.session_key) || String(record.session_key) !== sessionKey))
            return false;
          if (
            driverNumber &&
            (!Number.isSafeInteger(record.driver_number) || String(record.driver_number) !== driverNumber)
          )
            return false;
          return true;
        }) &&
        rows.every(
          (row) =>
            (!sessionKey || (Number.isSafeInteger(row.sessionKey) && String(row.sessionKey) === sessionKey)) &&
            (!driverNumber || (Number.isSafeInteger(row.driverNumber) && String(row.driverNumber) === driverNumber)),
        );
      cacheable = rows.length > 0 && matchesScope;
    } catch {
      cacheable = false;
    }
  }
  const headers = new Headers({
    "Content-Type": /^(application\/json|audio\/[-+.\w]+)/i.test(type) ? type : "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Cache-Control": cacheable ? "public, max-age=86400" : "no-store",
  });
  if (response.headers.has("retry-after")) headers.set("Retry-After", response.headers.get("retry-after")!);
  const result = new Response(body, { status: response.status, headers });
  if (cache && context && headers.get("cache-control")?.startsWith("public")) {
    context.waitUntil(cache.put(key, result.clone()).catch(() => {}));
  }
  return result;
}
