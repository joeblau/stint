"use client";

import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, List, Search, X } from "lucide-react";
import { circuits, season } from "@stint/replay-core/catalog";
import type { Circuit } from "@stint/replay-core/types";
import { Pack, DownloadProgress } from "./Pack";
import type { CalendarProps } from "../CalendarView";
import styles from "../CalendarView.module.css";
import { CountryFlag } from "./CountryFlag";
import { findCircuits, monthGrid, monthName, weekendDates, weekendStatus } from "./dates";

const year = Number(season[0].startDate.slice(0, 4));
export const allCircuits = [...circuits].sort((a, b) => a.title.localeCompare(b.title, "en"));
const weekdays = ["M", "T", "W", "T", "F", "S", "S"];

interface ScheduleProps extends Pick<CalendarProps, "onSelect" | "available" | "onOpen"> {
  selected: Circuit | null;
  now: number | null;
  month: number;
  onMonth: (month: number) => void;
  all: boolean;
  onAll: (value: boolean) => void;
  onClose?: () => void;
}

function MonthPicker({ selected, onSelect, month, onMonth, now }: ScheduleProps) {
  const [expanded, setExpanded] = useState(true);
  const start = useRef<{ x: number; y: number } | null>(null);
  const cells = monthGrid(year, month, season);
  return (
    <section className={styles.month} data-testid="calendar-month-grid" aria-label="Month calendar"
      aria-description="Race weekends use local dates. Swipe left for next month or right for the previous month."
      onTouchStart={event => {
        const point = event.touches[0];
        start.current = event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null;
      }}
      onTouchCancel={() => { start.current = null; }}
      onTouchEnd={event => {
        if (!start.current) return;
        const point = event.changedTouches[0];
        const dx = point.clientX - start.current.x;
        const dy = point.clientY - start.current.y;
        start.current = null;
        if (Math.abs(dx) >= Math.max(40, 1.5 * Math.abs(dy))) {
          onMonth(Math.max(1, Math.min(12, month + (dx < 0 ? 1 : -1))));
        }
      }}
    >
      <div className={styles.monthHeading}>
        <button type="button" className={styles.monthTitle} aria-expanded={expanded}
          title={expanded ? "Collapse month" : "Expand month"} onClick={() => setExpanded(!expanded)}>
          <span aria-live="polite" data-testid="calendar-month">{monthName(month)}</span><ChevronDown size={13} />
        </button>
        <button type="button" className={styles.icon} aria-label="Previous month" disabled={month <= 1}
          onClick={() => onMonth(month - 1)}><ChevronLeft size={17} /></button>
        <button type="button" className={styles.icon} aria-label="Next month" disabled={month >= 12}
          onClick={() => onMonth(month + 1)}><ChevronRight size={17} /></button>
      </div>
      {expanded && <div className={styles.monthGrid} key={month}>
        {weekdays.map((label, index) => <span className={styles.weekday} key={index}>{label}</span>)}
        {cells.map((cell, index) => {
          if (!cell?.race) return <span key={index}>{cell?.day}</span>;
          const { race, date, day } = cell;
          return (
            <button key={index} type="button" data-testid={`calendar-day-${month}-${day}`}
              data-completed={now !== null && weekendStatus(race, now) === "Completed"}
              aria-label={`${race.name}, ${day} ${monthName(month)} ${year}`}
              aria-pressed={race.id === selected?.id}
              title={`${race.name} · ${weekendDates(race)}`}
              data-start={date === race.startDate || index % 7 === 0 || day === 1}
              data-end={date === race.endDate || index % 7 === 6 || index === cells.length - 1}
              onClick={() => onSelect(race)}
            >{day}</button>
          );
        })}
      </div>}
    </section>
  );
}

export function Schedule(props: ScheduleProps) {
  const { selected, onSelect, available, now, all, onAll, onClose } = props;
  const [query, setQuery] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const active = useRef<HTMLLIElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  const items = all ? findCircuits(allCircuits, query) : season;
  const currentIndex = Math.max(0, items.findIndex(item => item.id === selected?.id));
  const choose = (circuit: Circuit) => {
    setQuery("");
    if (circuit.startDate) props.onMonth(Number(circuit.startDate.slice(5, 7)));
    onSelect(circuit);
  };
  // Scrolling the list itself avoids pulling the entire layout on mobile.
  useLayoutEffect(() => {
    const box = list.current;
    const row = active.current;
    if (!box) return;
    if (all && focusSearch.current) filter.current?.focus();
    focusSearch.current = false;
    if (!row || (all && query)) {
      box.scrollTop = 0;
      return;
    }
    function revealSelection() {
      if (!box || !row || !row.offsetHeight) return;
      const top = row.offsetTop;
      if (box.clientHeight > 0) {
        const rowsAbove = Math.floor((box.clientHeight / row.offsetHeight - 1) / 2);
        box.scrollTop = top - Math.max(0, rowsAbove) * row.offsetHeight;
      }
    }
    revealSelection();
    const observer = new ResizeObserver(revealSelection);
    observer.observe(box);
    return () => observer.disconnect();
  }, [selected?.id, all, query]);

  function focusRow(event: KeyboardEvent, index: number) {
    const destination = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1 };
    if (!Object.hasOwn(destination, event.key)) return;
    event.preventDefault();
    const target = destination[event.key as keyof typeof destination];
    list.current?.children[target]?.querySelector("button")?.focus();
  }

  return (
    <section className={styles.schedule} data-testid="season-schedule" aria-label="Choose a circuit">
      <div className={styles.sectionHeading}>
        <label className={styles.library}>
          <select aria-label="Browse circuits" value={all ? "all" : "season"} onChange={event => {
            setQuery("");
            onAll(event.currentTarget.value === "all");
          }}>
            <option value="season">{year} Season</option>
            <option value="all">All circuits</option>
          </select>
          <ChevronDown size={16} />
        </label>
        <button type="button" className={styles.icon}
          title={all ? "Season calendar" : "Find a circuit"}
          aria-label={all ? "Season calendar" : "Find a circuit"}
          onClick={() => { focusSearch.current = !all; setQuery(""); onAll(!all); }}>
          {all ? <CalendarDays size={18} /> : <Search size={18} />}
        </button>
        {onClose && <button type="button" className={styles.icon} aria-label="Close schedule"
          onClick={onClose}><X size={18} /></button>}
      </div>
      {all ? (
        <label className={styles.filter}>
          <Search size={16} />
          <input type="search" ref={filter} aria-label="Search circuits" value={query} placeholder="Circuit, city or country"
            autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && items.length) choose(items[0]);
              if (event.key === "ArrowDown") list.current?.querySelector("button")?.focus();
            }} />
        </label>
      ) : <MonthPicker {...props} />}
      <div className={styles.listTitle}>
        <h2>{all ? "Circuits" : "Race order"}</h2>
        <span aria-live="polite">{all ? `${items.length} of ${circuits.length}` : `${season.length} rounds`}</span>
      </div>
      <ul ref={list} className={styles.list}>
        {items.map((circuit, index) => {
          const current = selected?.id === circuit.id;
          const status = circuit.round && now !== null ? weekendStatus(circuit, now) : null;
          const round = String(circuit.round).padStart(2, "0");
          const title = all ? circuit.title : circuit.name;
          const subtitle = all
            ? `${circuit.country} · ${(circuit.length / 1_000).toFixed(3)} km`
            : `${circuit.city} · ${weekendDates(circuit)}`;
          return (
            <li key={circuit.id} ref={current ? active : undefined} data-current={current} data-future={!all && status !== "Completed" && !current}>
              <button type="button" className={styles.eventSelect}
                tabIndex={index === currentIndex ? 0 : -1}
                data-testid={`calendar-race-${circuit.id}`}
                aria-current={current ? "true" : undefined}
                aria-label={[`${all ? "" : `Round ${circuit.round}, `}${title}`, subtitle, status].filter(Boolean).join(", ")}
                onKeyDown={event => focusRow(event, index)}
                onClick={() => choose(circuit)}>
                {!all && <span className={styles.round}>{round}</span>}
                <CountryFlag code={circuit.code} />
                <span className={styles.place}>
                  <strong>{title}</strong>
                  <span>{subtitle}</span>
                </span>
              </button>
              <Pack circuit={circuit} compact sidebar available={available} onOpen={props.onOpen} now={now} />
            </li>
          );
        })}
        {items.length === 0 && <li className={styles.noResults}>
          <List size={22} />
          <p>No matching circuits</p>
          <button type="button" onClick={() => setQuery("")}>Clear search</button>
        </li>}
      </ul>
      <DownloadProgress />
    </section>
  );
}
