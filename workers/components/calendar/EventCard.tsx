"use client";

import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Plane, Play } from "lucide-react";
import { outlines, season } from "@stint/replay-core/catalog";
import type { Circuit, Source, Track } from "@stint/replay-core/types";
import { distanceKm, durationLabel } from "@stint/scene/globe/geodesy";
import { useDownload } from "@/lib/offline";
import { FlyoverClock } from "@stint/scene/map/flight";
import { cityName } from "@stint/scene/globe/pins";
import { Repeat } from "lucide-react";
import { HistoricalWarning } from "../sync/HistoricalDownload";
import { Pack } from "./Pack";
import type { CalendarProps } from "../CalendarView";
import styles from "../CalendarView.module.css";
import { CountryFlag } from "./CountryFlag";
import { weekendDates, weekendStatus } from "./dates";

interface EventProps extends Omit<CalendarProps, "reducedMotion"> {
  order: Circuit[];
  now: number | null;
  compact: boolean;
  onFlyover: () => void;
  onStart: (clock: FlyoverClock) => void;
  track?: Track;
  loading: boolean;
  error: string;
}

function TrackDrawing({ circuit }: { circuit: Circuit }) {
  const path = outlines[circuit.id];
  // Tighten the viewBox to fit the available space even for long, narrow tracks.
  const { x, y, viewBox } = useMemo(() => {
    const points = path.slice(1, -1).split(" ").map(pair => pair.split(",").map(Number));
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const left = Math.min(...xs) - 5, top = Math.min(...ys) - 5;
    const viewBox = [left, top, Math.max(...xs) + 5 - left, Math.max(...ys) + 5 - top].join(" ");
    return { x: xs[0], y: ys[0], viewBox };
  }, [path]);
  return (
    <div className={styles.track}>
      <svg viewBox={viewBox} role="img" aria-label={`${circuit.title} circuit outline`}>
        <g fill="none" strokeLinejoin="round" strokeLinecap="round">
          <path d={path} stroke="#050609" strokeWidth="7" />
          <path d={path} stroke="#f4f5f6" strokeWidth="3.2" />
          <path d={path} stroke="#fa302b" strokeWidth="3.3" pathLength="100" strokeDasharray="8 92" />
        </g>
        <circle cx={x} cy={y} r="4" fill="#e10600" stroke="#fff" strokeWidth="1.6" />
      </svg>
    </div>
  );
}

export function FlightLeg({ selected, guide }: { selected: Circuit; guide?: boolean }) {
  const origin = season.find(c => c.round === selected.round - 1);
  if (!origin) return null;
  const km = distanceKm(origin, selected);
  return (
    <div className={styles.leg} data-testid={guide ? undefined : "calendar-flight-leg"} title={`Flight from ${cityName(origin)} to ${cityName(selected)} at 900 km/h`}>
      <Plane size={14} />
      <span>From {cityName(origin)}</span>
      <span>{Math.round(km).toLocaleString("en-US")} km · {durationLabel(km)}</span>
    </div>
  );
}

const sources = { historical: "OpenF1 replay", preview: "Opening laps", demo: "Simulation" };

export function EventCard({ selected, onSelect, onOpen, onFlyover, source: preferred, onSource, available, order, now, compact, track, onStart, loading, error }: EventProps) {
  const [choice, setChoice] = useState<Source>();
  const download = useDownload(selected, available[selected.id]);
  const saved = download.status === "saved";
  const exported = saved ? download.source ?? available[selected.id] : available[selected.id];
  const [loop, setLoop] = useState(false);
  const [position, setPosition] = useState(0);
  function start(fraction: number) {
    if (!track) return onFlyover();
    const clock = new FlyoverClock(track, performance.now());
    clock.setLoop(loop);
    clock.seek(clock.duration * fraction);
    onStart(clock);
  }
  const pack = <Pack circuit={selected} now={now} onOpen={onOpen} available={available} compact={compact} />;
  const source: Source = !exported || (preferred ?? choice) === "demo" ? "demo" : exported;
  const status = now === null ? null : weekendStatus(selected, now);
  const number = String(selected.round).padStart(2, "0");
  const index = order.findIndex(circuit => circuit.id === selected.id);
  const previous = order[index - 1];
  const next = order[index + 1];

  return (
    <section className={styles.card} aria-label="Selected circuit">
      <div className={styles.cardTop}>
        <CountryFlag code={selected.code} />
        <span>
          {selected.round > 0 && <span>Round {number}</span>}
          <span>{status ?? selected.country}</span>
        </span>
        <button className={styles.icon} type="button" aria-label="Previous circuit" disabled={!previous}
          title={previous?.title} onClick={() => onSelect(previous)}><ChevronLeft size={18} /></button>
        <button className={styles.icon} type="button" aria-label="Next circuit" disabled={!next}
          title={next?.title} onClick={() => onSelect(next)}><ChevronRight size={18} /></button>
      </div>
      <div className={styles.identity} aria-live="polite">
        <h1 data-long={selected.title.length > 13}>{selected.title}</h1>
        <p>{selected.subtitle}</p>
      </div>
      <TrackDrawing circuit={selected} />
      <dl className={styles.stats}>
        {selected.round > 0 && (
          <div title={`${selected.timeZone} · ${status ?? "Local dates"}`}>
            <dt>Race weekend</dt>
            <dd>{weekendDates(selected)} {selected.startDate.slice(0,4)}</dd>
          </div>
        )}
        <div>
          <dt>Lap length</dt>
          <dd>{(selected.length / 1_000).toFixed(3)} km</dd>
        </div>
        {!selected.round && <div><dt>Demo lap</dt><dd>{selected.lapTime} s</dd></div>}
      </dl>
      <FlightLeg selected={selected} />
      <div className={styles.actions}>
        <div className={styles.tour}>
          <button type="button" className={styles.fly} title={error || "Fly over circuit"} aria-label="Fly over circuit"
            disabled={loading || !!error} data-testid="flyover-circuit" onClick={() => start(position)}>
            <Play size={14} fill="currentColor" /><span>{loading ? "Preparing…" : "Fly over"}</span>
          </button>
          {!compact && <>
            <input type="range" min="0" max="0.999" step="0.001" aria-label="Flyover starting point"
              data-testid="flyover-scrub" value={position} disabled={!track}
              onChange={event => setPosition(event.currentTarget.valueAsNumber)} />
            <button type="button" aria-label="Loop flyover" data-testid="flyover-loop"
              aria-pressed={loop} className={styles.icon} onClick={() => setLoop(!loop)}><Repeat size={15} /></button>
          </>}
        </div>
        <button type="button" className={styles.open} data-testid="open-calendar-race"
          onClick={() => onOpen(selected, source)}>
          {saved && source !== "demo" ? "Play saved replay" : "Open race"}<ArrowUpRight size={18} />
        </button>
        {compact && pack}
      </div>
      <div className={styles.source}>
        {exported ? (
          <label className={styles.sourceSelect}>
            <span>{sources[source]}</span>
            <ChevronDown size={13} />
            <select aria-label="Replay source" value={source}
              onChange={event => (onSource ?? setChoice)(event.target.value as Source)}>
              <option value={exported}>{sources[exported]}</option>
              <option value="demo">{sources.demo}</option>
            </select>
          </label>
        ) : <span>{sources.demo}</span>}
        {error && <span role="status">{error}</span>}
      </div>
      {saved && <HistoricalWarning id={selected.id} />}
      {!compact && <>
        {pack}
        <a className={styles.attribution} href="https://openf1.org" target="_blank" rel="noopener noreferrer">Race data by OpenF1</a>
      </>}
    </section>
  );
}
