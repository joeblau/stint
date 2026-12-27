import type { CarState, StandingColumn } from "@stint/replay-core/types";

export const columns = {
  gap:      { name: "Gap",      short: "Gap",  help: "Time behind the leader" },
  interval: { name: "Interval", short: "Int",  help: "Time to the next car ahead" },
  tyres:    { name: "Tyres",    short: "Tyre", help: "Compound and laps on this set" },
  time:     { name: "Time",     short: "Time", help: "Last completed lap" },
  sectors:  { name: "Sectors",  short: "S1–3", help: "Latest time for each sector" },
  best:     { name: "Best",     short: "Best", help: "Fastest lap so far" },
  pit:      { name: "Pit",      short: "Pit",  help: "Status and last stop duration" },
  diff:     { name: "Diff",     short: "Diff", help: "Change from the starting grid" },
  laps:     { name: "Laps",     short: "Laps", help: "Completed laps" },
} satisfies Record<StandingColumn, { name: string; short: string; help: string }>;

export const defaultOrder = Object.keys(columns) as StandingColumn[];

export function columnOrder(saved: unknown): StandingColumn[] {
  if (!Array.isArray(saved)) return [...defaultOrder];
  return [...new Set([...saved.filter((key) => defaultOrder.includes(key)), ...defaultOrder])];
}

export function moveColumn(order: StandingColumn[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= order.length || to >= order.length) return order;
  const next = [...order];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function timestamp(time: number) {
  const seconds = Number.isFinite(time) ? Math.max(0, Math.floor(time)) : 0;
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ":" : "") + two(Math.floor(seconds / 60) % 60) + ":" + two(seconds % 60);
}

export function two(value: number) {
  return String(value).padStart(2, "0");
}

function lapTime(time: number | null) {
  if (time === null || !Number.isFinite(time) || time < 0) return "—";
  const ms = Math.round(time * 1000);
  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(3);
  return minutes ? minutes + ":" + seconds.padStart(6, "0") : seconds;
}

/** Preserve source gap strings including "+1 LAP". Never fabricate a rank or a zero gap. */
export function cellText(car: CarState, column: StandingColumn) {
  switch (column) {
    case "gap":
    case "interval": {
      const gap = car[column];
      if (car.position === 1) return "LEADER";
      if (typeof gap === "number") return Number.isFinite(gap) ? "+" + gap.toFixed(3) : "—";
      const laps = /^\+?(\d+)\s*LAPS?$/i.exec(gap?.trim() ?? "");
      if (laps) return "+" + laps[1] + (Number(laps[1]) === 1 ? " LAP" : " LAPS");
      return gap || "—";
    }
    case "time": return lapTime(car.lastLap);
    case "best": return lapTime(car.bestLap);
    case "diff": {
      if (car.gridPosition == null || car.position < 1) return "—";
      const delta = car.gridPosition - car.position;
      return delta === 0 ? "–" : (delta > 0 ? "▲" : "▼") + Math.abs(delta);
    }
    case "pit": {
      if (car.inPit || car.pitStatus === "in") return "IN PIT";
      if (car.pitStatus === "out") return "OUT";
      if (!car.pitStops) return "—";
      return car.lastStop == null ? String(car.pitStops) : car.pitStops + "× " + car.lastStop.toFixed(1) + "s";
    }
    case "laps": return String(car.completedLaps ?? Math.max(0, car.lap - 1));
    case "tyres": return car.tyre ? car.tyre + (car.tyreAge == null ? "" : ", " + car.tyreAge + " laps") : "—";
    case "sectors": return [0, 1, 2].map((i) => sectorText(car.sectors[i])).join(", ");
  }
}


export function sectorText(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value.toFixed(1) : "–";
}

export function retirement(status?: string) {
  return status === "dnf" || status === "dns" || status === "dsq" ? status.toUpperCase() : undefined;
}
