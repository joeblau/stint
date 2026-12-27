import { circuits } from "@stint/replay-core/catalog";
import type { Camera, Circuit, Source } from "@stint/replay-core/types";

export const cameras: Camera[] = ["map", "chase", "onboard", "trackside", "aerial", "rearQuarter", "orbit", "film"];
export const defaultCircuit = circuits.find(c => c.id === "monaco")!;
export type Available = Record<string, "historical" | "preview">;
export type Route = {
  kind: "race" | "calendar";
  circuit: Circuit;
  year?: number;
  source?: Source;
  revision?: string;
  driver?: string;
  camera?: Camera;
  follow?: boolean;
  time?: number;
  rate?: number;
  paused?: boolean;
  flyover?: boolean;
};

export function parseLink(link: string): Route {
  const url = new URL(link, "https://blau.app");
  const match = /^\/stint\/race\/(\d{4})\/([a-z0-9-]+)\/?$/.exec(url.pathname);
  const params = url.searchParams;
  const startup = /^\/stint\/?$/.test(url.pathname);
  const id = match?.[2] ?? params.get("circuit")?.trim().toLowerCase();
  const year = Number(match?.[1] ?? 2026);
  const circuit = circuits.find(c => c.id === id);
  if ((!match && !startup) || !circuit || year < 1950 || year > 2100) return { kind: "calendar", circuit: circuit ?? defaultCircuit };
  const source = params.get("source");
  const camera = (params.get("film") === "1" ? "film" : params.get("camera")) as Camera;
  const revision = params.get("rev");
  const time = Number(params.get("t"));
  const rate = Number(params.get("rate"));
  return {
    kind: "race", circuit, year,
    source: source === "demo" || source === "historical" || source === "preview" || source === "live" ? source : undefined,
    revision: revision && /^[a-f0-9]{16,64}$/.test(revision) ? revision : undefined,
    camera: circuit.venue && cameras.includes(camera) ? camera : "map",
    driver: params.get("driver")?.toUpperCase(),
    follow: params.get("follow") === "1",
    time: params.get("t")?.trim() && time >= 0 && Number.isFinite(time) ? time : undefined,
    rate: [0.5, 1, 2, 4].includes(rate) ? rate : undefined,
    paused: params.get("paused") === "1",
    flyover: params.get("flyover") === "1",
  };
}

export function routePath(route: Route) {
  const { circuit, kind, driver, source, camera, time, follow, paused, rate, flyover } = route;
  if (kind === "calendar") return "/stint/calendar?circuit=" + circuit.id;
  const query = new URLSearchParams();
  if (source) query.set("source", source);
  if (route.revision) query.set("rev", route.revision);
  if (driver) query.set("driver", driver);
  if (camera && camera !== "map") query.set("camera", camera);
  if (follow) query.set("follow", "1");
  if (time != null) query.set("t", String(Number(time.toFixed(6))));
  if (paused) query.set("paused", "1");
  if (rate && rate !== 1) query.set("rate", String(rate));
  if (flyover) query.set("flyover", "1");
  const year = route.year ?? 2026;
  if (!Number.isInteger(year) || year < 1950 || year > 2100) throw new RangeError("Invalid race year");
  return `/stint/race/${year}/${circuit.id}${query.size ? "?" + query : ""}`;
}

export function activeRoute(route: Route, replace: boolean) {
  const url = routePath(route);
  if (location.pathname + location.search !== url) {
    if (replace) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }
  document.title = (route.kind === "calendar" ? "2026 Race Calendar" : route.circuit.title + " " + (route.year ?? 2026) + " · Race Replay") + " · Stint";
}
