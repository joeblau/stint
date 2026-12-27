import {
  useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent, type PointerEvent,
} from "react";
import {
  ArrowLeftRight, ArrowUpDown, Check, ChevronDown, ChevronUp, CircleDot, Columns3, Ellipsis,
  Flag, GripVertical, Repeat, RotateCcw, Star, Timer, Trophy, Wrench,
} from "lucide-react";
import type { CarState, StandingColumn } from "@stint/replay-core/types";
import type { HUDProps } from "@/lib/viewer";
import { eventCount, raceFinished, retirementsAt } from "@stint/replay-core/events";
import { Panel } from "./Panel";
import { cellText, columnOrder, columns, defaultOrder, moveColumn, retirement, sectorText } from "./format";
import s from "./Standings.module.css";

const shortScreen = "(max-width: 740px), (max-height: 500px)";
const preferenceKey = "standings-column";
const icons = {
  gap: Flag, interval: ArrowLeftRight, tyres: CircleDot, time: Timer, sectors: Columns3,
  best: Trophy, pit: Wrench, diff: ArrowUpDown, laps: Repeat,
} satisfies Record<StandingColumn, typeof Flag>;
const sources = { live: "Live", demo: "Demo", historical: "Replay", preview: "Opening laps" };
const favoriteCount = 4;
const statusDescriptions: Record<string, string> = { DNF: "Did not finish", DNS: "Did not start", DSQ: "Disqualified" };

function subscribeLayout(change: () => void) {
  const mq = window.matchMedia(shortScreen);
  mq.addEventListener("change", change);
  return () => mq.removeEventListener("change", change);
}

interface PickerProps {
  order: StandingColumn[];
  column: StandingColumn;
  onChange(order: StandingColumn[]): void;
  onSelect(key: StandingColumn): void;
  onClose(): void;
}

function ColumnPicker({ order, column, onChange, onSelect, onClose }: PickerProps) {
  const [drag, setDrag] = useState<{ key: StandingColumn; to: number } | null>(null);
  const ordered = drag ? moveColumn(order, order.indexOf(drag.key), drag.to) : order;
  const list = useRef<HTMLOListElement>(null);

  function onMove(event: PointerEvent<HTMLOListElement>) {
    if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const { top, height } = event.currentTarget.getBoundingClientRect();
    const index = Math.floor((event.clientY - top) * order.length / height);
    const to = Math.max(0, Math.min(index, order.length - 1));
    if (to !== drag.to) setDrag({ key: drag.key, to });
  }

  function onKey(event: KeyboardEvent, index: number) {
    const destinations: Record<string, number> = {
      ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: order.length - 1,
    };
    if (!(event.key in destinations)) return;
    event.preventDefault();
    onChange(moveColumn(order, index, destinations[event.key]));
  }

  return (
    <Panel title="Standings columns" position="columns" onClose={onClose}>
      <p className={s.hint}>Drag to reorder. The first four appear in the timing tower.</p>
      <ol
        className={s.picker}
        ref={list}
        onPointerMove={onMove}
        onPointerUp={() => {
          if (drag) onChange(ordered);
          setDrag(null);
        }}
        onLostPointerCapture={() => setDrag(null)}
      >
        {ordered.map((key, index) => {
          const item = columns[key];
          const Icon = icons[key];
          const favorite = index < favoriteCount;
          return (
            <li key={key} data-dragging={drag?.key === key}>
              <button
                type="button"
                className={s.option}
                aria-pressed={key === column}
                data-testid={"standings-column-row-" + key}
                onClick={() => onSelect(key)}
              >
                <Icon size={14} /><span>{item.name}</span>{key === column && <Check size={13} />}
                <small>{item.help}</small>
              </button>
              <button
                type="button"
                className={s.star}
                aria-label={(favorite ? "Remove " : "Add ") + item.name + (favorite ? " from" : " to") + " favorites"}
                aria-pressed={favorite}
                onClick={() => onChange(moveColumn(order, index, favorite ? favoriteCount : favoriteCount - 1))}
              >
                <Star size={15} fill={favorite ? "currentColor" : "none"} />
              </button>
              <span className={s.moves}>
                <button type="button" aria-label={"Move up " + item.name} disabled={index === 0}
                  onClick={() => onChange(moveColumn(order, index, index - 1))}><ChevronUp size={14} /></button>
                <button type="button" aria-label={"Move down " + item.name} disabled={index === order.length - 1}
                  onClick={() => onChange(moveColumn(order, index, index + 1))}><ChevronDown size={14} /></button>
              </span>
              <span
                className={s.grip}
                role="slider" tabIndex={0}
                aria-orientation="vertical"
                aria-label={"Reorder " + item.name}
                aria-valuemin={1} aria-valuemax={order.length}
                aria-valuenow={index + 1}
                aria-valuetext={"Position " + (index + 1) + (favorite ? ", favorite" : "")}
                onKeyDown={(event) => onKey(event, index)}
                onPointerDown={(event) => {
                  if (event.button !== 0 || !event.isPrimary) return;
                  list.current?.setPointerCapture(event.pointerId);
                  setDrag({ key, to: index });
                }}
              >
                <GripVertical size={17} />
              </span>
            </li>
          );
        })}
      </ol>
      <button type="button" className={s.resetOrder} onClick={() => onChange(defaultOrder)}>
        <RotateCcw size={13} />Reset order
      </button>
    </Panel>
  );
}

function Timing({ car, column, text }: { car: CarState; column: StandingColumn; text: string }) {
  if (column === "sectors") {
    return <span className={s.sectors}>{[0, 1, 2].map((i) => (
      <span key={i} data-tone={car.sectors[i] == null ? "missing" : car.sectorColors?.[i] ?? "normal"}>{sectorText(car.sectors[i])}</span>
    ))}</span>;
  }
  if (column === "tyres" && car.tyre) {
    return <span className={s.tyre}>
      <span data-compound={car.tyre}>{car.tyre}</span>{car.tyreAge ?? "—"}
    </span>;
  }
  const tone = column === "time" ? car.lastLapColor
    : column === "best" ? car.bestLapColor
    : column === "diff" ? text.startsWith("▲") ? "personal" : text.startsWith("▼") ? "lost" : null
    : column === "pit" ? car.inPit ? "in" : car.pitStatus : null;
  return <span className={s.value} data-tone={tone ?? (["time", "best", "pit"].includes(column) && text !== "—" ? "neutral" : undefined)} data-leader={text === "LEADER"}>{text}</span>;
}

type StandingProps = Pick<HUDProps,
  "seekRevision" | "playing" | "frame" | "circuit" | "replay" | "selectedDriverId" | "onSelectDriver" | "reducedMotion" | "prefs" | "onPreferences"
> & { scrubbing: boolean; onOpenChange(open: boolean): void };

export function Standings({
  seekRevision, playing, scrubbing, frame, circuit, replay, selectedDriverId, onSelectDriver, reducedMotion, prefs, onPreferences, onOpenChange,
}: StandingProps) {
  const compact = useSyncExternalStore(subscribeLayout, () => window.matchMedia(shortScreen).matches, () => false);
  const [toggled, setToggled] = useState(false);
  const [more, setMore] = useState(false);
  const [column, setColumn] = useState<StandingColumn>("gap");
  const panel = useRef<HTMLElement>(null);
  const tower = useRef<HTMLOListElement>(null);
  const previous = useRef({ ids: "", time: 0, seekRevision, replay });
  const order = columnOrder(prefs.favorites);
  const favorites = order.slice(0, favoriteCount);
  const expanded = compact ? toggled : !toggled;
  const ids = frame.cars.map((car) => car.driver.id).join(",");
  const selected = frame.cars.find((car) => car.driver.id === selectedDriverId);
  const mobileOpen = compact && expanded;
  const { extras, drivers } = replay;
  const through = extras ? eventCount(extras.raceControl, frame.time) : 0;
  const finished = raceFinished(replay, frame.time);
  const statuses = useMemo(() => retirementsAt(extras, drivers, through, finished), [extras, drivers, through, finished]);
  const mini = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!compact || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (expanded) tower.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({ preventScroll: true });
    else mini.current?.focus({ preventScroll: true });
  }, [compact, expanded]);
  const Overflow = favorites.includes(column) ? Ellipsis : icons[column];
  const speed = selected?.speedKPH == null ? null : selected.speedKPH / (prefs.units === "mph" ? 1.609344 : 1);
  const animations = useRef<Animation[]>([]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(preferenceKey) ?? localStorage.getItem("stint:column:v1");
      const value = defaultOrder.find((key) => saved === key);
      if (value) setColumn(value);
    } catch { /* Preferences are optional in private browsing. */ }
  }, []);

  function choose(key: StandingColumn) {
    setColumn(key);
    setMore(false);
    try { localStorage.setItem(preferenceKey, key); } catch { /* In-memory selection still works. */ }
  }

  useEffect(() => setToggled(false), [compact]);
  useEffect(() => onOpenChange(more || mobileOpen), [more, mobileOpen, onOpenChange]);
  useEffect(() => {
    if (!mobileOpen || more) return;
    function outside(event: globalThis.PointerEvent) {
      if (!panel.current?.contains(event.target as Node)) setToggled(false);
    }
    function key(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      restoreFocus.current = true;
      setToggled(false);
    }
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [mobileOpen, more]);

  useLayoutEffect(() => {
    tower.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedDriverId, expanded]);

  // Retain each driver's DOM node through a pass. Jump cuts and rewinds snap into place.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { ids, time: frame.time, seekRevision, replay };
    const list = tower.current;
    const jump = !list || !before.ids || !playing || scrubbing || reducedMotion ||
      replay !== before.replay || before.seekRevision !== seekRevision ||
      frame.time < before.time || frame.time - before.time > 0.6;
    if (!jump && before.ids === ids) return;
    animations.current.forEach(animation => animation.cancel());
    animations.current = [];
    if (jump || frame.time === before.time) return;
    const old = before.ids.split(",");
    const rows = Array.from(list.children) as HTMLElement[];
    if (rows.length < 2) return;
    const stride = rows[1].offsetTop - rows[0].offsetTop;
    rows.forEach((row, index) => {
      const original = old.indexOf(row.dataset.driver!);
      if (original < 0 || original === index) return;
      animations.current.push(row.animate(
        [{ transform: "translateY(" + (original - index) * stride + "px)" }, { transform: "translateY(0)" }],
        { duration: 400, easing: "cubic-bezier(.23,1,.32,1)" },
      ));
      const rank = row.querySelector("." + s.rank);
      if (rank) animations.current.push(rank.animate([
        { opacity: .2, transform: "translateY(" + Math.sign(original - index) * 6 + "px)" },
        { opacity: 1, transform: "translateY(0)" },
      ], { duration: 250, easing: "ease-in-out" }));
    });
  }, [frame.time, ids, reducedMotion, scrubbing, replay, seekRevision, playing, expanded]);

  return (
    <section
      ref={panel}
      className={s.panel}
      aria-label="Standings"
      data-testid="standings-panel"
      data-expanded={expanded}
      data-column={column}
    >
      <button
        type="button"
        className={s.heading}
        aria-expanded={expanded}
        aria-label={(expanded ? "Collapse" : "Show") + " standings for " + circuit.title}
        title={circuit.subtitle}
        onClick={() => { restoreFocus.current = compact; setToggled(!toggled); }}
      >
        <span className={s.venue}>
          <strong>Standings</strong>
          <small>{sources[replay.source]} · {frame.cars.length}</small>
        </span>
        <span className={s.lap}>
          <small>Lap</small>
          <strong>{frame.lap}{replay.totalLaps != null && <span> / {replay.totalLaps}</span>}</strong>
        </span>
        <ChevronDown size={14} aria-hidden />
      </button>
      {expanded ? <>
        <div className={s.bar} role="group" aria-label="Timing column">
          {favorites.map((key) => {
            const Icon = icons[key];
            return (
            <button
              type="button" key={key} aria-pressed={key === column}
              aria-label={columns[key].name} title={columns[key].help}
              onClick={() => choose(key)}
            ><Icon size={15} /></button>
            );
          })}
          <button type="button" aria-label="More columns" title="All columns and favorites"
            aria-haspopup="dialog" aria-expanded={more}
            aria-description={"Current column " + columns[column].name}
            aria-pressed={!favorites.includes(column)} onClick={() => setMore(true)}>
            <Overflow key={favorites.includes(column) ? "more" : column} size={15} />
          </button>
        </div>
        <ol key={replay.revision} className={s.list} ref={tower} aria-label={"Drivers by position, " + columns[column].help.toLowerCase()}>
          {frame.cars.map((car) => {
            const { driver } = car;
            const name = driver.name.split(" ").at(-1) || driver.id;
            const status = retirement(statuses.get(driver.id));
            const timing = status ?? cellText(car, column);
            return (
              <li key={driver.id} data-driver={driver.id}>
                <button
                  type="button" className={s.row}
                  style={{ "--team": driver.color } as CSSProperties}
                  aria-pressed={selectedDriverId === driver.id}
                  data-testid={"driver-" + driver.id}
                  aria-label={driver.name + ", " + driver.team + ", position " + (car.position || "unknown")}
                  aria-description={status ? statusDescriptions[status] : columns[column].name + " " + timing}
                  title={driver.name + " · " + driver.team + " · " + columns[column].name + " " + timing}
                  onClick={() => {
                    onSelectDriver(driver.id);
                    if (compact) { restoreFocus.current = true; setToggled(false); }
                  }}
                >
                  <span className={s.rank}>{car.position || "—"}</span>
                  <span className={s.driver}>
                    <span className={s.name}>{name}<small>{driver.team}</small></span>
                    <span className={s.code}>{driver.id}</span>
                  </span>
                  {status ? <span className={s.value} data-tone={status === "DNS" ? "neutral" : "lost"}>{status}</span>
                    : <Timing car={car} column={column} text={timing} />}
                </button>
              </li>
            );
          })}
        </ol>
        {selected && <footer className={s.footer}>
          <span>{selected.driver.name}</span>
          <span>{speed === null || !Number.isFinite(speed) ? "—" : Math.round(speed) + " " + prefs.units}</span>
        </footer>}
      </> : selected && (
        <button type="button" ref={mini} className={s.miniRow} aria-label="Show standings" aria-expanded={false}
          aria-description={selected.driver.name + ", position " + (selected.position || "unknown") + ", " +
            (retirement(statuses.get(selected.driver.id)) ?? cellText(selected, "gap"))} onClick={() => { restoreFocus.current = compact; setToggled(!toggled); }}>
          <span className={s.marker} style={{ background: selected.driver.color }} />
          <b>{selected.driver.id}</b>
          <span>{selected.position ? "P" + selected.position : "—"}</span>
          <span>{retirement(statuses.get(selected.driver.id)) ?? cellText(selected, "gap")}</span>
        </button>
      )}
      {more && <ColumnPicker
        column={column} order={order} onSelect={choose} onClose={() => setMore(false)}
        onChange={(favorites) => onPreferences({ favorites })}
      />}
    </section>
  );
}
