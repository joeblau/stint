"use client";

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { CalendarDays, Globe2, Info, Minus, Plus, X } from "lucide-react";
import { dataUrl } from "@stint/replay-core/assets";
import { circuits, loadTrack, season } from "@stint/replay-core/catalog";
import type { Circuit, Source, Track } from "@stint/replay-core/types";
import { FlyoverClock } from "@stint/scene/map/flight";
import SeasonGlobe, { type StageProps } from "./SeasonGlobe";
import FlyoverControls from "./FlyoverControls";
import { SoundtrackToggle } from "./AudioSettings";
import { EventCard, FlightLeg } from "./calendar/EventCard";
import { nextRace, weekendDates } from "./calendar/dates";
import { allCircuits, Schedule } from "./calendar/Schedule";
import styles from "./CalendarView.module.css";

export interface CalendarProps extends StageProps {
  selected: Circuit;
  onSelect: (circuit: Circuit) => void;
  onOpen: (circuit: Circuit, source?: Source, year?: number) => void;
  source?: Source;
  onSource?: (source: Source) => void;
  available: Record<string, "historical" | "preview">;
  active?: boolean;
  raceTrack?: Track;
}

const compactMode = "(max-width: 799px), (max-height: 560px)";
const isCompact = () => window.matchMedia(compactMode).matches;
function watchViewport(notify: () => void) {
  const media = window.matchMedia(compactMode);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

export default function CalendarView(props: CalendarProps) {
  const { selected, onSelect, available, active = true, transitioning, suspended } = props;
  const compact = useSyncExternalStore(watchViewport, isCompact, () => false);
  const guide = useId();
  const [resetKey, reset] = useState(0);
  const [zoomKey, zoom] = useState(0);
  const [all, setAll] = useState(!selected.round);
  const [month, setMonth] = useState(() => Number((selected.startDate || season[0].startDate).slice(5, 7)));
  const [now, setNow] = useState<number | null>(null);
  const lastRound = useRef(selected.round ? selected : season[0]);
  const drawer = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [cleared, clear] = useState(false);
  const [tour, setTour] = useState<FlyoverClock>();
  const [track, setTrack] = useState<Track>();
  const [error, setError] = useState("");
  const [loadingTour, waitForTour] = useState(false);
  const visible = active || !!transitioning;
  const current = cleared && !transitioning ? null : selected;
  const cachedTrack = props.raceTrack?.id === current?.id ? props.raceTrack : undefined;
  const currentTrack = current?.id === track?.id ? track : cachedTrack;
  const end = useCallback(() => { setTour(undefined); waitForTour(false); }, []);
  const first = useRef<Circuit | null>(selected);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    clear(false);
    end();
    if (first.current !== selected) first.current = null;
    const automatic = !!first.current && !new URLSearchParams(location.search).has("circuit");
    if (!selected.startDate) { setAll(true); return; }
    lastRound.current = selected;
    const start = Number(selected.startDate.slice(5, 7));
    const last = Number(selected.endDate.slice(5, 7));
    setMonth(value => automatic ? Number(nextRace()?.startDate.slice(5, 7) ?? 12) : value === last ? last : start);
  }, [selected, end]);

  useEffect(() => {
    if (transitioning || !visible) {
      end();
      clear(false);
      drawer.current?.close();
    }
  }, [visible, transitioning, end]);

  useEffect(() => {
    setError("");
    if (!current) { setTrack(undefined); return; }
    if (!visible || currentTrack) return;
    const controller = new AbortController();
    const { signal } = controller;
    void loadTrack(current.id, signal).then(value => {
      if (!signal.aborted) setTrack(value);
    }).catch(() => {
      if (!signal.aborted) { setError("Circuit tour unavailable."); waitForTour(false); }
    });
    return () => controller.abort();
  }, [current, currentTrack, visible]);

  useEffect(() => {
    if (loadingTour && currentTrack) {
      waitForTour(false);
      setTour(new FlyoverClock(currentTrack, performance.now()));
    }
  }, [loadingTour, currentTrack]);

  useEffect(() => {
    const pause = () => tour?.setSuspended(!!suspended || document.hidden);
    pause();
    document.addEventListener("visibilitychange", pause);
    return () => document.removeEventListener("visibilitychange", pause);
  }, [suspended, tour]);

  useEffect(() => { if (!compact) setOpen(false); }, [compact]);

  const choose = useCallback((circuit: Circuit) => {
    drawer.current?.close();
    clear(false);
    end();
    onSelect(circuit);
  }, [onSelect, end]);

  if (!visible) return null;
  const switchList = (showAll: boolean) => {
    setAll(showAll);
    if (!showAll && current && !current.round) choose(lastRound.current);
  };
  const schedule = { selected: current, onSelect: choose, available, now, month, onMonth: setMonth, all, onAll: switchList, onOpen: props.onOpen };
  const includeArchive = all || (!!current && !current.round);

  return (
    <div className={styles.calendar} data-cleared={!current} inert={!!transitioning} data-transition={transitioning}>
      <SeasonGlobe {...props} circuits={includeArchive ? circuits : season} selected={current} onSelect={choose}
        track={currentTrack} resetKey={resetKey} zoomKey={zoomKey} tour={tour} onEnd={end} statusTime={now}
        onFlyover={() => { if (!error) waitForTour(true); }} />
      {tour ? <>
        <span role="status" className={styles.flying}>Flying over {selected.title}</span>
        <FlyoverControls clock={tour} onEnd={end} />
      </> : <div className={styles.panels}>
        {compact ? (
          <dialog ref={drawer} className={styles.drawer} aria-label="Race schedule" onClose={() => setOpen(false)}
            onClick={event => { if (event.currentTarget === event.target) drawer.current?.close(); }}>
            {open && <Schedule {...schedule} onClose={() => drawer.current?.close()} />}
          </dialog>
        ) : <Schedule {...schedule} />}
        {current && <EventCard key={selected.id} {...props} onSelect={choose} now={now} compact={compact}
          loading={loadingTour} error={error} track={currentTrack} onStart={setTour}
          onFlyover={() => waitForTour(true)} order={includeArchive ? allCircuits : season} />}
        <aside className={styles.around}>
          <strong>Around the world</strong>
          <span>Completed</span><span>Upcoming</span>
        </aside>
        <div className={styles.globeControls} role="group" aria-label="Globe controls">
          {compact && <button type="button" className={styles.showSchedule} aria-haspopup="dialog" aria-label="Schedule"
            onClick={() => { setOpen(true); drawer.current?.showModal(); }}>
            <CalendarDays size={16} /><span>Schedule</span>
          </button>}
          <SoundtrackToggle />
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => zoom(value => value - 1)}>
            <Minus size={17} />
          </button>
          <button type="button" title="Reset globe" aria-label="Entire globe" data-testid="entire-globe"
            onClick={() => { end(); clear(true); reset(value => value + 1); }}>
            <Globe2 size={17} /><span>Entire globe</span>
          </button>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => zoom(value => value + 1)}>
            <Plus size={17} />
          </button>
          <button type="button" popoverTarget={guide} aria-label="Globe guide and credits" title="Globe guide and credits">
            <Info size={15} />
          </button>
        </div>
        <section id={guide} popover="auto" role="dialog" aria-label="Globe guide" className={styles.guide}>
          <div className={styles.sectionHeading}>
            <h2>Globe guide</h2>
            <button type="button" className={styles.icon} popoverTarget={guide} popoverTargetAction="hide"
              aria-label="Close guide"><X size={18} /></button>
          </div>
          <ul className={styles.legend}>
            <li>Selected</li><li>Completed</li><li>{includeArchive ? "Upcoming or archived" : "Upcoming"}</li>
          </ul>
          <p>Drag or use the arrow keys to rotate. Pinch, scroll or use + and − to zoom.</p>
          <p>Select a round to see its circuit. Choose a group to zoom in, or the red pin for a flyover.</p>
          {current && current.round > 0 && <div className={styles.localTime}>
            <strong>{current.title} · {weekendDates(current)}</strong>
            <p>Local dates in {current.timeZone}</p>
            <FlightLeg selected={current} guide />
          </div>}
          <p>Map data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>
            {" · "}<a href="https://overturemaps.org/attribution/" target="_blank" rel="noopener noreferrer">Overture Maps Foundation</a></p>
          <footer>
            <a href={dataUrl("globe/credits.txt")} target="_blank" rel="noopener noreferrer">Globe credits</a>
            <a href="/stint/credits/notices.txt" target="_blank" rel="noopener noreferrer">Third-party notices</a>
            <a href="https://openf1.org" target="_blank" rel="noopener noreferrer">Race data by OpenF1</a>
          </footer>
        </section>
      </div>}
    </div>
  );
}
