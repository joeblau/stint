// OpenNext generates this module during build:worker. Keep the platform's
// WebSocket upgrade Response intact instead of passing it through Next's HTTP adapter.
// @ts-ignore Generated during production packaging.
import app from "./.open-next/worker.js";
// @ts-ignore Generated during production packaging.
export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";
import { proxy } from "./lib/sync/proxy";
import { routeLive, type RelayEnv } from "./live-relay";
export { LiveRaceHub } from "./live-relay";

export default {
  fetch(request: Request, env: RelayEnv, context: { waitUntil(task: Promise<unknown>): void }) {
    const path = new URL(request.url).pathname;
    if (path === "/stint/api/openf1") return proxy(request, context);
    if (path === "/stint/api/live/v1/stream") return routeLive(request, env);
    return app.fetch(request, env, context);
  },
};
