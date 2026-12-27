import { endpoints, type Endpoint } from "./schema";
import { audioLimit, audioURL, bounded, jsonLimit } from "./limits";

type Context = { waitUntil(task: Promise<unknown>): void };
/** Direct worker handler keeps the 100 MB location stream out of Next's
 * response buffering. Only a canonical historical URL is shared at the edge. */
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
  let historical = false;
  try {
    if (audio && query.size === 1) url = audioURL(audio);
    else {
      const endpoint = query.get("endpoint") as Endpoint;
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
  if (cache && !request.headers.has("x-stint-refresh")) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return hit;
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
  let body = response.body && bounded(response.body, limit);
  let cacheable = false;
  if (body && historical && response.ok && type.startsWith("application/json")) {
    // OpenF1 streams chunked JSON. Inspect only the prefix so empty results
    // stay fresh, without constructing a giant string inside the isolate.
    const reader = body.getReader();
    const first = await reader.read();
    if (!first.done) {
      cacheable = /^\s*\[\s*\{/.test(new TextDecoder().decode(first.value.subarray(0, 128)));
      body = new ReadableStream({
        start(controller) {
          controller.enqueue(first.value);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
    } else body = null;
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
