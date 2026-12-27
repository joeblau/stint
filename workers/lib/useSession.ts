"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dataUrl } from "@stint/replay-core/assets";
import { circuits, loadTrack } from "@stint/replay-core/catalog";
import { filmStart } from "@stint/scene/venue/edits";
import type { Camera, Circuit, Driver, Lighting, Replay, Source, WeatherOverride } from "@stint/replay-core/types";
import { activeRoute, defaultCircuit, parseLink, type Available, type Route } from "./navigation";
import { Player } from "./player";
import { claimLive } from "./sync/access";
import { replayKey, useSavedReplays, getSavedRevision } from "./offline";

async function readIndex(signal: AbortSignal): Promise<Available> {
  const response = await fetch(dataUrl("replays/index.json"), { signal, cache: "no-cache" });
  if (!response.ok) throw new Error("Race library unavailable");
  const source = await response.json();
  const result: Available = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    const match = /^(?:(\d{4})-)?([a-z0-9]+)$/.exec(key);
    if (!match || !circuits.some(c => c.id === match[2])) continue;
    if (value === "historical" || value === "preview") result[key] = value;
  }
  return result;
}

export const FILM_DURATION = 30;
const DRIVER_ID_PREFIX = "ID:";

/** Explicit driver ID route token. Avoids collision with legacy bare car numbers. */
export function formatDriverToken(id: string) {
  return DRIVER_ID_PREFIX + id;
}

/** Resolve a URL route driver token strictly within its namespace:
 * - `ID:<id>` (case-insensitive prefix) or non-numeric tokens resolve by driver ID only.
 * - Legacy bare numeric tokens (`^\d+$`) resolve by car number only. */
export function resolveDriverToken(drivers: readonly Driver[], token: string | undefined): Driver | undefined {
  const trimmed = token?.trim();
  if (!trimmed) return undefined;
  if (/^id:/i.test(trimmed)) {
    const id = trimmed.slice(3);
    if (!id) return undefined;
    return drivers.find(d => d.id === id) ?? drivers.find(d => d.id.toUpperCase() === id.toUpperCase());
  }
  if (/^\d+$/.test(trimmed)) {
    return drivers.find(d => String(d.number) === trimmed);
  }
  return drivers.find(d => d.id === trimmed) ?? drivers.find(d => d.id.toUpperCase() === trimmed.toUpperCase());
}

export function selectSessionDriver(
  drivers: readonly Driver[],
  routeDriver: string | undefined,
  filmHero: string | undefined,
  previousDriver: string | undefined,
) {
  if (routeDriver?.trim()) {
    return (resolveDriverToken(drivers, routeDriver) ?? drivers[0]).id;
  }
  for (const id of [filmHero, previousDriver]) {
    if (id === undefined) continue;
    const matched = drivers.find(d => d.id === id);
    if (matched) return matched.id;
  }
  return drivers[0].id;
}

/** Return the film start time only when the full 30-second window fits within [firstPlaybackTime, duration]. */
export function resolveFilmStart(
  replay: Pick<Replay, "film" | "firstPlaybackTime" | "duration">,
  circuitId: string,
): number | undefined {
  const start = replay.film ? replay.film.start : filmStart(circuitId);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(replay.firstPlaybackTime) ||
    !Number.isFinite(replay.duration) ||
    start < replay.firstPlaybackTime ||
    start + FILM_DURATION > replay.duration
  ) {
    return undefined;
  }
  return start;
}

export function shouldExitFilm(
  replay: Pick<Replay, "film" | "firstPlaybackTime" | "duration">,
  circuitId: string,
  time: number,
  reducedMotion: boolean,
  buffering: boolean,
) {
  if (reducedMotion) return true;
  const start = resolveFilmStart(replay, circuitId);
  if (start === undefined) return true;
  return !buffering && (time < start || time >= start + FILM_DURATION);
}

type Session = {
  year: number;
  player: Player;
  driver: string;
  camera: Camera;
  follow: boolean;
  lighting: Lighting;
  weather: WeatherOverride;
  flyoverStart: number | null;
  overviewReset: number;
};

async function loadPlayer(route: Route, source: Source, signal: AbortSignal) {
  const takeWorker = source === "live" ? claimLive(route.circuit.id, signal) : undefined;
  const track = await loadTrack(route.circuit.id, signal);
  let replay: Replay | undefined;
  try {
    if (source === "demo") {
      const { createDemo } = await import("@stint/replay-core/demo");
      signal.throwIfAborted();
      replay = createDemo(track);
    } else if (source === "live") {
      const { openLive } = await import("./sync/live");
      signal.throwIfAborted();
      replay = await openLive(track, signal, takeWorker!());
    } else {
      const { openHistorical } = await import("./history");
      signal.throwIfAborted();
      replay = await openHistorical(track, signal, route.year, source);
      if (replay.source !== source) throw new Error("This replay has been replaced. Choose the latest version from the calendar.");
      if (route.revision && !replay.revision?.startsWith(route.revision)) {
        throw new Error("This link uses a different replay revision. Open the current race from the calendar.");
      }
    }
    const film = route.camera === "film" && source !== "live";
    if (film && !replay.film) {
      const { planCircuitFilm } = await import("@stint/scene/venue/film");
      replay.film = await planCircuitFilm(track, replay, signal);
    }
    const filmWindowStart = film ? resolveFilmStart(replay, track.id) : undefined;
    const time = Math.max(replay.firstPlaybackTime, Math.min(replay.duration,
      route.time ?? (source === "live" ? replay.duration - .25 : filmWindowStart ?? replay.firstPlaybackTime)));
    signal.throwIfAborted();
    await replay.ensure(time);
    signal.throwIfAborted();
    const frame = replay.sample(time);
    if (!frame) throw new Error("Opening frame unavailable.");
    return new Player(route.circuit, track, replay, frame);
  } catch (e) {
    replay?.dispose();
    throw e;
  }
}

export function sessionLink(s: Session, withTime: boolean): Route {
  const { player, driver, camera, follow, flyoverStart } = s;
  return {
    kind: "race", year: s.year, circuit: player.circuit, driver: driver ? formatDriverToken(driver) : undefined,
    source: player.replay.source, camera, follow, rate: player.clock.rate, flyover: flyoverStart !== null,
    revision: player.replay.source !== "demo" ? player.replay.revision?.slice(0, 16) : undefined,
    ...withTime && { time: player.getFrame().time, paused: true },
  };
}

/** A copied moment always opens paused. The address bar remembers play intent. */
export function rememberSession(session: Session) {
  const { player } = session;
  activeRoute({ ...sessionLink(session, false), time: player.clock.time, paused: !player.clock.playing }, true);
}

/** Route changes stage the new replay completely before releasing the old one. */
export function useSession(reducedMotion: boolean) {
  const [ready, setReady] = useState(false);
  const [racing, setRacing] = useState(false);
  // A direct race link should not fetch the calendar's globe during staging.
  // Once opened, retain its selection and month across round trips.
  const [calendarOpened, setCalendarOpened] = useState(false);
  const [selected, setSelected] = useState(defaultCircuit);
  const [library, setLibrary] = useState<Available>({});
  const saved = useSavedReplays();
  const available = useMemo(() => {
    const result = { ...library };
    for (const [key, source] of Object.entries(saved)) {
      if (result[key] !== "historical") result[key] = source;
    }
    return result;
  }, [library, saved]);
  const [session, setSession] = useState<Session | null>(null);
  const [pending, setPending] = useState<Route | null>(null);
  const [failure, setFailure] = useState<{ route: Route; message: string } | null>(null);
  const staging = useRef<AbortController | null>(null);
  const current = useRef(session);
  const latest = useRef({ available, reducedMotion, saved });
  latest.current = { available, reducedMotion, saved };
  current.current = session;
  const patch = useCallback((changes: Partial<Session>) => {
    setSession(previous => previous && { ...previous, ...changes });
  }, []);

  const navigate = useCallback(async (route: Route, push = true) => {
    staging.current?.abort();
    staging.current = null;
    setFailure(null);
    setPending(null);
    const previous = current.current;
    if (route.kind === "calendar") {
      setCalendarOpened(true);
      if (push) {
        if (previous) rememberSession(previous);
        activeRoute(route, false);
      }
      setSelected(route.circuit);
      setRacing(false);
      if (previous?.player.live) {
        previous.player.dispose();
        current.current = null;
        setSession(null);
      } else if (previous?.flyoverStart != null) patch({ flyoverStart: null });
      return;
    }

    const { circuit } = route;
    const year = route.year ?? 2026;
    const key = replayKey(circuit.id, year);
    const source = route.source ?? latest.current.available[key] ?? (year === 2026 ? "demo" : "historical");
    const revision = route.revision ?? (source === latest.current.saved[key] ? getSavedRevision(key) : undefined);
    const same = previous && previous.player.circuit.id === circuit.id && previous.player.replay.source === source &&
      previous.year === year && (!revision || previous.player.replay.revision?.startsWith(revision));
    if (!previous) setSelected(circuit);
    const stage = new AbortController();
    staging.current = stage;
    if (!same) setPending(route);
    try {
      const player = same ? previous.player : await loadPlayer(route, source, stage.signal);
      if (stage.signal.aborted) {
        if (!same) player.dispose();
        return;
      }
      const { replay, clock } = player;
      const flyover = !!route.flyover && !latest.current.reducedMotion;
      let camera = circuit.venue && !route.flyover ? route.camera ?? (same ? previous.camera : "map") : "map";
      const filmWindowStart = camera === "film" ? resolveFilmStart(replay, circuit.id) : undefined;
      if (camera === "film" && (latest.current.reducedMotion || source === "live" || filmWindowStart === undefined)) {
        camera = "chase";
      }
      const driver = selectSessionDriver(
        replay.drivers,
        route.driver,
        camera === "film" ? replay.film?.hero : undefined,
        previous?.driver,
      );
      if (same && route.time !== undefined) player.seek(route.time);
      if (route.rate) clock.setRate(route.rate);
      if (route.flyover || route.paused) clock.pause();
      else if ((!same || route.time !== undefined) && clock.time < clock.duration) clock.play();
      const next: Session = {
        year, player, driver, camera, follow: !route.flyover && (route.follow ?? previous?.follow ?? false),
        flyoverStart: flyover ? performance.now() : null,
        overviewReset: previous?.overviewReset ?? 0,
        lighting: same ? previous.lighting : "raceTime",
        weather: same ? previous.weather : "auto",
      };
      if (push) activeRoute({ ...sessionLink(next, false), time: clock.time, paused: !clock.playing }, false);
      if (!same) previous?.player.dispose();
      current.current = next;
      setSession(next);
      setSelected(circuit);
      setRacing(true);
    } catch (err) {
      if (!stage.signal.aborted) {
        stage.abort();
        setFailure({ route, message: err instanceof Error ? err.message : "Race unavailable." });
      }
    } finally {
      if (staging.current === stage) {
        setPending(null);
        staging.current = null;
      }
    }
  }, [patch]);

  useEffect(() => {
    const aborter = new AbortController();
    let started = false;
    const boot = () => {
      if (aborter.signal.aborted) return;
      started = true;
      setReady(true);
      void navigate(parseLink(location.href), false);
    };
    const fetchIndex = async () => {
      try {
        const index = await readIndex(AbortSignal.any([aborter.signal, AbortSignal.timeout(7000)]));
        if (aborter.signal.aborted) return;
        setLibrary(index);
        const sources = { ...latest.current.available };
        for (const [key, source] of Object.entries(index)) {
          if (sources[key] !== "historical") sources[key] = source;
        }
        latest.current.available = sources;
      } catch { /* Demo sessions remain playable without a historical library. */ }
    };
    const index = fetchIndex();
    const initial = parseLink(location.href);
    if (initial.kind === "race" && !initial.source) void index.then(() => { if (!started) boot(); });
    else boot();
    // BFCache can retain a mounted React tree, including workers. Never let
    // an outstanding navigation or a live subscription outlive this page.
    const leave = () => {
      started = true;
      staging.current?.abort();
      staging.current = null;
      setPending(null);
      const active = current.current;
      if (active?.player.live) {
        active.player.dispose();
        current.current = null;
        setSession(null);
        setRacing(false);
      }
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) boot(); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    window.addEventListener("popstate", boot);
    window.addEventListener("online", fetchIndex);
    return () => {
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("popstate", boot);
      window.removeEventListener("online", fetchIndex);
      aborter.abort();
      staging.current?.abort();
      current.current?.player.dispose();
      current.current = null;
    };
  }, [navigate]);

  const activePlayer = session?.player;
  useEffect(() => {
    if (!activePlayer || !activePlayer.circuit.venue || activePlayer.replay.film ||
        activePlayer.replay.source === "live" || reducedMotion) return;
    const abort = new AbortController();
    const { replay, track } = activePlayer;
    void import("@stint/scene/venue/film").then(async ({ planCircuitFilm }) => {
      abort.signal.throwIfAborted();
      const film = await planCircuitFilm(track, replay, abort.signal);
      if (film && !abort.signal.aborted && current.current?.player === activePlayer) {
        replay.film = film;
        patch({});
      }
    }).catch(error => {
      if (!abort.signal.aborted) console.warn("Film unavailable", error);
    });
    return () => abort.abort();
  }, [activePlayer, reducedMotion, patch]);

  const cancel = useCallback(() => {
    staging.current?.abort();
    staging.current = null;
    setPending(null);
    setFailure(null);
    if (racing && current.current) rememberSession(current.current);
    else {
      setCalendarOpened(true);
      activeRoute({ kind: "calendar", circuit: selected }, true);
    }
  }, [racing, selected]);

  const select = useCallback((circuit: Circuit) => {
    setSelected(circuit);
    activeRoute({ circuit, kind: "calendar" }, true);
  }, []);

  const onDriver = useCallback((driver: string) => {
    const s = current.current;
    if (!s?.player.replay.drivers.some(d => d.id === driver)) return;
    patch({ driver, flyoverStart: null, camera: s.camera === "film" ? "chase" : s.camera });
  }, [patch]);

  const onCamera = useCallback((camera: Camera) => {
    const s = current.current;
    if (!s || !s.player.circuit.venue) return;
    if (camera === "film") {
      if (latest.current.reducedMotion || s.player.replay.source === "live") return;
      const start = resolveFilmStart(s.player.replay, s.player.circuit.id);
      if (start === undefined) return;
      const { film } = s.player.replay;
      const hero = film?.hero && s.player.replay.drivers.some(d => d.id === film.hero) ? film.hero : s.driver;
      s.player.seek(start);
      s.player.clock.play();
      s.player.notify();
      patch({ camera, driver: hero, flyoverStart: null });
    } else patch({ camera, flyoverStart: null });
  }, [patch]);

  return { ready, racing, calendarOpened, selected, select, session, pending, failure, available, navigate, cancel,
    onDriver, onCamera, patch };
}
