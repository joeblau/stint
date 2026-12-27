import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { ArrowRight, ChevronRight, Flag, Gauge, ListFilter, Info, ShieldAlert, ShieldCheck } from "lucide-react";
import { emptyExtras, eventCount, finalClassification, hasFlagCoverage, raceFinished, speedTrapAt,
  type TrackFlag } from "@stint/replay-core/events";
import type { HUDProps } from "@/lib/viewer";
import { timestamp } from "../hud/format";
import s from "./Events.module.css";

import {
  appearance, computeVirtualWindow, DEFAULT_VIEWPORT_HEIGHT, flagLabels, message, RACE_CONTROL_EAGER_LIMIT, speedBar,
  streamsFor,
} from "./inspector";
import { Provenance } from "../sync/Provenance";

type InspectorProps = Pick<HUDProps, "frame" | "prefs" | "replay" | "onSeek">;

export function Inventory({ replay, frame, prefs, onSeek }: InspectorProps) {
  const extras = replay.extras ?? emptyExtras;
  const through = eventCount(extras.lapTelemetry, frame.time);
  const leaders = useMemo(() => speedTrapAt(extras, extras.lapTelemetry[through - 1]?.time ?? -Infinity), [extras, through]);
  const results = useMemo(
    () => finalClassification(replay, frame.time).filter(
      (entry) => entry.status !== "finished" || (Number.isSafeInteger(entry.finishPosition) && (entry.finishPosition as number) > 0),
    ),
    [replay, frame.time],
  );
  const { manifest } = replay;
  const streams = useMemo(() => Object.entries(streamsFor({ manifest, extras })), [manifest, extras]);
  const demo = replay.source === "demo";
  const locked = !!manifest?.verified;
  const Lock = demo ? Info : locked ? ShieldCheck : ShieldAlert;
  const unit = prefs.units === "mph" ? 1 / 1.609344 : 1;
  return (
    <div className={s.inventory}>
      <div className={s.source} data-locked={locked}>
        <Lock size={18} aria-hidden />
        <strong>{demo ? "DEMO" : locked ? "LOCKED" : "UNLOCKED"}</strong>
        <Provenance replay={replay} time={frame.time} />
      </div>
      {manifest && <dl className={s.metadata}>
        <dt>Session Key</dt><dd>{manifest.sessionKey ?? "—"}</dd>
        <dt>Circuit ID</dt><dd>{manifest.circuitId}</dd>
        <dt>Downloaded</dt><dd>{manifest.downloadedAt ? new Date(manifest.downloadedAt).toLocaleString() : "—"}</dd>
        <dt>Lock SHA-256</dt><dd title={manifest.circuitSHA256}>{manifest.circuitSHA256?.slice(0, 12) ?? "—"}</dd>
        <dt>Rectification</dt><dd>{manifest.rectificationSummary?.trim() || "Clean geometry"}</dd>
      </dl>}
      <h3 className={s.cardHeading}>Streams <small>{streams.filter(([, present]) => present).length}/9</small></h3>
      <div className={s.streams}>
        {streams.map(([name, present]) => (
          <span key={name} role="img" data-present={present} aria-label={name + (present ? ": Included" : ": Not bundled")}>{name}</span>
        ))}
      </div>

      <h3 className={s.cardHeading}><Gauge size={15} aria-hidden />Speed trap <small>{prefs.units}</small></h3>
      {!leaders.length && <p className={s.note}>{extras.lapTelemetry.length
        ? "No speed trap readings yet." : "Speed trap data is unavailable."}</p>}
      {leaders.map((lap) => (
        <button className={s.speed} key={lap.driverID} type="button" onClick={() => onSeek(lap.time)}
                title={`Jump to lap ${lap.lapNumber} at ${timestamp(lap.time)}`}>
          <b>{lap.driverID}</b><span>L{lap.lapNumber}</span>
          <i><i style={{width: (speedBar(lap.stSpeed, leaders[leaders.length - 1].stSpeed, leaders[0].stSpeed) * 100) + "%"}} /></i>
          <b>{Math.round(lap.stSpeed * unit)}</b><ChevronRight size={13} aria-hidden />
        </button>
      ))}
      {results.length > 0 && (
        <table className={s.results}>
          <caption>Final classification</caption>
          <thead><tr><th>Pos</th><th>Driver</th><th>Laps</th><th>Pts</th></tr></thead>
          <tbody>{results.map(entry => (
            <tr key={entry.driverID}>
              <td>{entry.status === "finished" ? entry.finishPosition : entry.status.toUpperCase()}</td>
              <th scope="row">{entry.driverID}</th>
              <td>{entry.lapsCompleted ?? "—"}</td>
              <td>{entry.points ?? "—"}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

const tabs = ["Flags & FIA", "Overtakes", "Pack Lock"] as const;
const RACE_CONTROL_ROW_HEIGHT = 72;
const OVERTAKE_ROW_HEIGHT = 44;

export function RaceControlPanel(props: InspectorProps & { flag: TrackFlag; hasFlagFeed?: boolean }) {
  const { replay, frame, onSeek, flag } = props;
  const [tab, setTab] = useState<typeof tabs[number]>("Flags & FIA");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: DEFAULT_VIEWPORT_HEIGHT });
  const { raceControl, overtakes } = replay.extras ?? emptyExtras;
  const hasFlags = props.hasFlagFeed ?? hasFlagCoverage(raceControl);
  const flags = tab === "Flags & FIA";
  const items = flags ? raceControl : overtakes;
  const count = flags && raceFinished(replay, frame.time) ? items.length : eventCount(items, frame.time);
  const rowHeight = flags ? RACE_CONTROL_ROW_HEIGHT : OVERTAKE_ROW_HEIGHT;
  const end = replay.duration;

  useEffect(() => {
    setScroll((prev) => (prev.top === 0 ? prev : { ...prev, top: 0 }));
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [tab, replay]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const height = el.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
      setScroll((prev) => (prev.height === height ? prev : { ...prev, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tab]);

  const win = computeVirtualWindow({
    total: tab === "Pack Lock" ? 0 : count,
    scrollTop: scroll.top,
    viewportHeight: scroll.height,
    rowHeight,
    eagerLimit: RACE_CONTROL_EAGER_LIMIT,
  });

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    if (tab === "Pack Lock" || count <= RACE_CONTROL_EAGER_LIMIT) return;
    const el = event.currentTarget;
    const nextTop = el.scrollTop;
    const nextHeight = el.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    setScroll((prev) => {
      const prevWin = computeVirtualWindow({
        total: count, scrollTop: prev.top, viewportHeight: prev.height, rowHeight, eagerLimit: RACE_CONTROL_EAGER_LIMIT,
      });
      const nextWin = computeVirtualWindow({
        total: count, scrollTop: nextTop, viewportHeight: nextHeight, rowHeight, eagerLimit: RACE_CONTROL_EAGER_LIMIT,
      });
      if (prevWin.start === nextWin.start && prevWin.end === nextWin.end && prev.height === nextHeight) return prev;
      return { top: nextTop, height: nextHeight };
    });
  }, [tab, count, rowHeight]);

  const entries = useMemo(() => {
    if (tab === "Pack Lock" || !count) return null;
    const rows = [];
    const seen = new Map<string, number>();
    for (let displayIndex = win.start; displayIndex < win.end; displayIndex++) {
      const sourceIndex = count - 1 - displayIndex;
      if (flags) {
        const event = raceControl[sourceIndex];
        const dup = seen.get(event.id) ?? 0;
        seen.set(event.id, dup + 1);
        const key = dup === 0 ? event.id : `${event.id}#${sourceIndex}`;
        const { label, color } = appearance(event);
        rows.push(
          <button type="button" key={key} className={s.message} onClick={() => onSeek(event.time)}
                  disabled={event.time > end} title={event.time > end ? "Post-race" : `Jump to ${timestamp(event.time)}`}>
            <span className={s.eventMeta}>
              <i className={s.eventDot} style={{ backgroundColor: color }} data-type={label} aria-hidden />
              <b data-type={label} style={{ backgroundColor: color }}>{label}</b>
              {event.sector != null && <span>S{event.sector}</span>}
              {event.lapNumber != null && <span>L{event.lapNumber}</span>}
              <time>{event.time > end ? "Post-race" : timestamp(event.time)}</time>
              {event.time <= end && <ChevronRight size={12} aria-hidden />}
            </span>
            <span>{message(event)}</span>
          </button>,
        );
      } else {
        const event = overtakes[sourceIndex];
        const dup = seen.get(event.id) ?? 0;
        seen.set(event.id, dup + 1);
        const key = dup === 0 ? event.id : `${event.id}#${sourceIndex}`;
        rows.push(
          <button type="button" className={s.overtake} onClick={() => onSeek(event.time)} key={key}
                  title={`Jump to overtake at ${timestamp(event.time)}`}
                  aria-label={`${event.overtakingDriverID} passes ${event.overtakenDriverID} for P${event.position} at ${timestamp(event.time)}`}>
            <strong>{event.overtakingDriverID}</strong><ArrowRight size={13} aria-hidden />
            <span>{event.overtakenDriverID}</span>
            <small data-lead={event.position === 1}>P{event.position}</small>
            <time>{timestamp(event.time)}</time><ChevronRight size={13} aria-hidden />
          </button>,
        );
      }
    }
    if (!win.virtualized) return rows;
    return (
      <div
        data-virtualized="true"
        data-total-count={count}
        style={{ paddingTop: win.paddingTop, paddingBottom: win.paddingBottom }}
      >
        {rows}
      </div>
    );
  }, [tab, count, flags, raceControl, overtakes, onSeek, end, win.start, win.end, win.virtualized, win.paddingTop, win.paddingBottom]);
  const EmptyIcon = flags ? Flag : ListFilter;
  const label = flags ? "race control messages" : "overtakes";
  return (
    <div className={s.panelBody}>
      <div className={s.asOf}>
        <span
          className={s.badge}
          aria-label={"Track status: " + (hasFlags ? flagLabels[flag] : "No flag feed")}
          data-flag={hasFlags ? flag : undefined}
        >
          {hasFlags ? flagLabels[flag] : "No flag feed"}
        </span>
        <time>{replay.source === "demo" ? "Simulated" : replay.source === "live" ? "Live" :
            (replay.manifest?.year ?? replay.startDate?.slice(0, 4) ?? "") + " Pack"} · As of {timestamp(frame.time)}</time>
      </div>
      <div role="group" data-testid="race-pack-tabs" aria-label="Race control sections" className={s.tabs}>
        {tabs.map(name => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>
        ))}
      </div>
      <div className={s.scroll} key={tab} ref={scrollRef} onScroll={onScroll}>
        {tab === "Pack Lock" ? <Inventory {...props} /> : entries || (
          <div className={s.empty}>
            <EmptyIcon size={22} aria-hidden />
            <p>{items.length ? `No ${label} yet.` : `This replay has no recorded ${label}.`}</p>
          </div>
        )}
      </div>
    </div>
  );
}
