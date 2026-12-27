import { networkInterfaces } from "node:os";
import { mkdirSync } from "node:fs";
import { evaluate } from "./check-budgets";
import type { Report } from "@stint/scene/bench/probe";
import { authorize, entryPath } from "./ipad-session";

const lan = Object.values(networkInterfaces()).flat().find(entry =>
  entry?.family === "IPv4" && !entry.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address));
const hostname = process.env.STINT_LAN_IP || lan?.address;
const cert = process.env.STINT_TLS_CERT;
const key = process.env.STINT_TLS_KEY;
if (!hostname || !cert || !key)
  throw Error("Set STINT_LAN_IP and STINT_TLS_CERT / STINT_TLS_KEY for a trusted local HTTPS origin. See tools/bench/README.md.");
const upstream = new URL(process.env.STINT_BASE_URL || "http://127.0.0.1:20000");
const runId = crypto.randomUUID();
const session = "__Host-StintQA=" + crypto.randomUUID();
const collector = "/__stint_bench/" + runId;
let complete = false;
const server = Bun.serve({
  hostname, port: Number(process.env.STINT_LAN_PORT || 20000), tls: { cert: Bun.file(cert), key: Bun.file(key) },
  maxRequestBodySize: 512 * 1024,
  async fetch(request, host) {
    const url = new URL(request.url);
    // A private LAN can include other devices. Only the printed launch URL
    // may establish a short-lived same-origin session for reading QA files.
    const access = authorize(request, host.url.origin, runId, session);
    if (!access || complete) return new Response(null, { status: 404 });
    if (url.pathname === collector && request.method === "POST" && request.headers.get("origin") === url.origin &&
        request.headers.get("content-type") === "application/json") {
      complete = true;
      try {
        const report = await request.json() as Report;
        if (report.target !== "ipad-safari" || report.version !== 1) throw Error("Unexpected report");
        const result = evaluate(report, undefined, process.argv.includes("--quick"));
        const path = "build/bench/" + new Date().toISOString().replaceAll(":", "-") + "-ipad-safari";
        mkdirSync("build/bench", { recursive: true });
        await Bun.write(path + ".json", JSON.stringify(report, null, 2) + "\n");
        await Bun.write(path + ".md", result.markdown);
        console.log(path + ".json\n" + result.markdown);
        if (result.failures.length) process.exitCode = 1;
        setTimeout(() => void server.stop(true), 1200);
        return new Response(null, { status: 204 });
      } catch {
        complete = false;
        return new Response(null, { status: 422 });
      }
    }
    // This is a narrowly scoped read-only proxy for the production app. Never
    // forward client cookies, auth, mutations or other local endpoints.
    if (!["GET", "HEAD"].includes(request.method) || !/^\/stint(?:\/|$)/.test(url.pathname) ||
        /^\/stint\/api(?:\/|$)/.test(url.pathname) || /%(2f|5c|2e)/i.test(url.pathname))
      return new Response(null, { status: 404 });
    const headers = new Headers();
    for (const name of ["range", "if-none-match", "if-modified-since"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    url.searchParams.delete("runId");
    const response = await fetch(new URL(url.pathname + url.search, upstream), {
      headers, method: request.method, redirect: "manual", signal: request.signal,
    });
    const outgoing = new Headers(response.headers);
    for (const name of ["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection"])
      outgoing.delete(name);
    if (access === "launch") {
      outgoing.set("Set-Cookie", session + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600");
      outgoing.set("Referrer-Policy", "no-referrer");
      outgoing.set("Cache-Control", "private, no-store");
    }
    return new Response(response.body, { status: response.status, headers: outgoing });
  },
});
const url = new URL(entryPath, server.url);
url.search = "bench=1&source=historical&paused=1&onboardingCompleted=1&runId=" + runId;
if (process.argv.includes("--quick")) url.searchParams.set("quick", "1");
console.log("Open on the physical iPad in Safari\n" + url.href);
