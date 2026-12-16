#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const ASSETS_DIR = join(REPO_ROOT, "unreal/Assets");
const CAR_DIR = join(REPO_ROOT, "apple/Stint/Resources/Car");
const VIEWER_HTML_PATH = join(import.meta.dir, "viewer.html");

const PORT = Number(process.env.PORT ?? "4590");

/**
 * Parses a Wavefront .obj into interleaved flat Float32Arrays:
 * [vertexCount(u32), pos(float32 * 3 * N), norm(float32 * 3 * N)]
 * Keeps the browser zero-dependency and loads Stint's real F1 car geometry in < 5 ms.
 */
function compileOBJToBinary(objPath: string): Uint8Array {
  const text = readFileSync(objPath, "utf8");
  const v: number[] = [];
  const vn: number[] = [];
  const outPos: number[] = [];
  const outNorm: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("v ")) {
      const p = line.split(/\s+/);
      v.push(Number(p[1]), Number(p[2]), Number(p[3]));
    } else if (line.startsWith("vn ")) {
      const p = line.split(/\s+/);
      vn.push(Number(p[1]), Number(p[2]), Number(p[3]));
    } else if (line.startsWith("f ")) {
      const tokens = line.split(/\s+/).slice(1);
      const verts: Array<{ vi: number; ni: number }> = [];
      for (const tok of tokens) {
        const parts = tok.split("/");
        let vi = parseInt(parts[0], 10);
        if (vi < 0) vi = v.length / 3 + vi;
        else vi -= 1;
        let ni = -1;
        if (parts[2]) {
          ni = parseInt(parts[2], 10);
          if (ni < 0) ni = vn.length / 3 + ni;
          else ni -= 1;
        }
        verts.push({ vi, ni });
      }
      for (let i = 1; i + 1 < verts.length; i++) {
        const tri = [verts[0], verts[i], verts[i + 1]];
        const p0x = v[tri[0].vi * 3], p0y = v[tri[0].vi * 3 + 1], p0z = v[tri[0].vi * 3 + 2];
        const p1x = v[tri[1].vi * 3], p1y = v[tri[1].vi * 3 + 1], p1z = v[tri[1].vi * 3 + 2];
        const p2x = v[tri[2].vi * 3], p2y = v[tri[2].vi * 3 + 1], p2z = v[tri[2].vi * 3 + 2];
        // Face normal fallback if vn missing
        const ux = p1x - p0x, uy = p1y - p0y, uz = p1z - p0z;
        const wx = p2x - p0x, wy = p2y - p0y, wz = p2z - p0z;
        let fnx = uy * wz - uz * wy;
        let fny = uz * wx - ux * wz;
        let fnz = ux * wy - uy * wx;
        const fl = Math.hypot(fnx, fny, fnz) || 1;
        fnx /= fl; fny /= fl; fnz /= fl;

        for (const tv of tri) {
          outPos.push(v[tv.vi * 3], v[tv.vi * 3 + 1], v[tv.vi * 3 + 2]);
          if (tv.ni >= 0 && tv.ni * 3 + 2 < vn.length) {
            outNorm.push(vn[tv.ni * 3], vn[tv.ni * 3 + 1], vn[tv.ni * 3 + 2]);
          } else {
            outNorm.push(fnx, fny, fnz);
          }
        }
      }
    }
  }

  const vertexCount = outPos.length / 3;
  const buf = new ArrayBuffer(4 + outPos.length * 4 + outNorm.length * 4);
  new DataView(buf).setUint32(0, vertexCount, true);
  new Float32Array(buf, 4, outPos.length).set(outPos);
  new Float32Array(buf, 4 + outPos.length * 4, outNorm.length).set(outNorm);
  return new Uint8Array(buf);
}

const carBins = new Map<string, Uint8Array>();
for (const part of ["body", "wheel-front", "wheel-rear", "flap"]) {
  const p = join(CAR_DIR, `${part}.obj`);
  if (existsSync(p)) {
    carBins.set(part, compileOBJToBinary(p));
  }
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/index.html") {
      return new Response(Bun.file(VIEWER_HTML_PATH), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }

    if (path === "/api/health") {
      return Response.json({
        ok: true,
        circuit: "miami",
        glbExists: existsSync(join(ASSETS_DIR, "miami/miami-track.glb")),
        carParts: Array.from(carBins.keys()),
      });
    }

    if (path.startsWith("/assets/car/")) {
      const part = path.replace("/assets/car/", "").replace(/\.bin$/, "");
      const bin = carBins.get(part);
      if (!bin) return new Response("Not found", { status: 404 });
      return new Response(bin, {
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=3600" },
      });
    }

    if (path.startsWith("/assets/")) {
      const rel = path.slice("/assets/".length);
      if (rel.includes("..")) return new Response("Forbidden", { status: 403 });
      const filePath = join(ASSETS_DIR, rel);
      if (!existsSync(filePath)) return new Response("Not found", { status: 404 });
      const ct = filePath.endsWith(".glb")
        ? "model/gltf-binary"
        : filePath.endsWith(".json")
          ? "application/json; charset=utf-8"
          : "application/octet-stream";
      return new Response(Bun.file(filePath), {
        headers: { "Content-Type": ct, "Cache-Control": "no-cache" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`Stint 3D Miami Offline Preview running at http://127.0.0.1:${server.port}`);
