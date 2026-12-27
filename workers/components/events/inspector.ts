import { emptyExtras, hasFlagCoverage, type RaceControlEvent, type TrackFlag } from "@stint/replay-core/events";
import type { Replay } from "@stint/replay-core/types";

export const flagLabels: Record<TrackFlag, string> = {
  green: "Green flag", yellow: "Yellow flag", doubleYellow: "Double yellow", red: "Red flag",
  virtualSafetyCar: "Virtual safety car", safetyCar: "Safety car", chequered: "Chequered flag",
};

export function flagTitle(flag: TrackFlag, sectors: readonly number[]) {
  if (flag === "red") return "Red flag — Suspended";
  if ((flag === "yellow" || flag === "doubleYellow") && sectors.length) {
    const title = flag === "yellow" ? "Yellow" : flagLabels[flag];
    return title + " · Sector" + (sectors.length > 1 ? "s " : " ") + [...sectors].sort((a, b) => a - b).join(", ");
  }
  return flagLabels[flag];
}

export function message(entry: RaceControlEvent) {
  return entry.message.trim() || entry.flag || entry.category;
}

export function appearance(event: RaceControlEvent) {
  const flag = event.flag?.trim().toUpperCase();
  const text = message(event).toUpperCase();
  const ended = /\b(ENDED|CLEAR)\b/.test(text);
  const orange = "#F59E0B", green = "#1E9E5A", red = "#E10600", yellow = "#F2C230";
  const chip = (label: string, color: string) => ({ label, color });
  if (flag === "CHEQUERED" || text.includes("CHEQUERED")) return chip("CHEQUERED", "#0B0B0B");
  if (flag === "RED" || text.includes("RED FLAG")) return chip("RED FLAG", red);
  if (/VIRTUAL SAFETY CAR|\bVSC\b/.test(text)) return chip(ended ? "VSC ENDED" : "VSC", ended ? green : orange);
  if (event.category.toUpperCase().replace(/[ _]/g, "") === "SAFETYCAR" || text.includes("SAFETY CAR")) {
    return chip(ended ? "SC ENDED" : "SAFETY CAR", ended ? green : orange);
  }
  if (flag === "BLACK" || flag === "BLACK AND ORANGE" || /PENALTY|DISQUALIF|STOP AND GO|DRIVE THROUGH/.test(text)) return chip("PENALTY", red);
  if (/TRACK LIMITS|DELETED/.test(text)) return chip("TRACK LIMITS", orange);
  if (flag === "BLACK AND WHITE" || /INVESTIGATION|NOTED|INCIDENT|STEWARDS|REPRIMAND|INFRINGE/.test(text)) return chip("STEWARDS", orange);
  if (flag === "DOUBLE YELLOW" || text.includes("DOUBLE YELLOW")) return chip("DOUBLE YELLOW", yellow);
  if (flag === "YELLOW" || text.includes("YELLOW")) return chip("YELLOW", yellow);
  if (flag === "BLUE" || text.includes("BLUE FLAG")) return chip("BLUE FLAG", "#3A8DFF");
  if (flag === "GREEN" || flag === "CLEAR" || /GREEN LIGHT|TRACK CLEAR/.test(text)) return chip("GREEN", green);
  if (/\bDRS\b/.test(text)) return chip("DRS", text.includes("DISABLED") ? orange : green);
  return chip("FIA", "#A7A7A7");
}

export function flagDetail(flag: TrackFlag, latest?: RaceControlEvent) {
  if (!latest) return "";
  const value = message(latest);
  if (flag === "green") return value;
  // A sector can clear during a suspension without releasing the field.
  if (latest.scope?.toUpperCase() === "SECTOR" || latest.scope?.toUpperCase() === "DRIVER") return "";
  if (flag === "red" && /^RED(?: FLAG)?(?: - RACE SUSPENDED)?$/i.test(value)) return "";
  if (flag === "chequered" && /^CHEQUERED(?: FLAG)?$/i.test(value)) return "";
  if ((flag === "yellow" || flag === "doubleYellow") &&
      (/^(DOUBLE )?YELLOW/i.test(value) || /^(DOUBLE )?YELLOW$/i.test(latest.flag ?? ""))) return "";
  if ((flag === "safetyCar" || flag === "virtualSafetyCar") && /^(VSC|(VIRTUAL )?SAFETY CAR) DEPLOYED/i.test(value)) return "";
  return value;
}

export function streamsFor({manifest, extras = emptyExtras}: Pick<Replay, "manifest" | "extras">) {
  const tokens = new Set(manifest?.streams?.map(s => s.trim().toLowerCase()));
  const has = (...names: string[]) => names.some(name => tokens.has(name));
  const laps = extras.lapTelemetry;
  const hasFlags = hasFlagCoverage(extras.raceControl) || (!extras.raceControl.length && has("flags"));
  const hasValidResults = extras.classifications.some(
    (entry) => entry.status !== "finished" || (Number.isSafeInteger(entry.finishPosition) && (entry.finishPosition as number) > 0),
  );
  return {
    Telemetry: !!manifest || !!laps.length,
    Motion: !!manifest?.motionSHA256 && has("motion"),
    Flags: hasFlags,
    Weather: has("weather") || !!extras.weather.length,
    Radio: has("team_radio", "radio") || !!extras.teamRadio.length || !!manifest?.audio.length,
    Pits: has("pits", "pit", "pit_stops", "stints") || laps.some(l => l.isPitOutLap),
    Overtakes: has("overtakes") || !!extras.overtakes.length,
    Sectors: has("sectors", "lap_telemetry", "laps") || laps.some(l => l.sector1 != null || l.sector2 != null || l.sector3 != null),
    Results: hasValidResults || (!extras.classifications.length && has("classifications", "results", "session_result")),
  };
}

export function speedBar(speed: number, minSpeed: number, maxSpeed: number) {
  const floor = Math.max(0, minSpeed - 12);
  return Math.min(1, Math.max(.22, (speed - floor) / Math.max(1, maxSpeed - floor)));
}

export const DEFAULT_VIEWPORT_HEIGHT = 320;
export const RACE_CONTROL_EAGER_LIMIT = 100;
export const TEAM_RADIO_EAGER_LIMIT = 40;

export interface VirtualWindow {
  start: number;
  end: number;
  paddingTop: number;
  paddingBottom: number;
  virtualized: boolean;
}

export interface VirtualWindowOptions {
  total: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
  eagerLimit?: number;
}

export function computeVirtualWindow({
  total,
  scrollTop,
  viewportHeight,
  rowHeight,
  overscan = 8,
  eagerLimit = RACE_CONTROL_EAGER_LIMIT,
}: VirtualWindowOptions): VirtualWindow {
  if (total <= 0) {
    return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0, virtualized: false };
  }
  if (total <= eagerLimit) {
    return { start: 0, end: total, paddingTop: 0, paddingBottom: 0, virtualized: false };
  }
  const safeRow = Math.max(1, rowHeight);
  const safeViewport = Math.max(
    safeRow,
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT,
  );
  const maxScroll = Math.max(0, total * safeRow - safeViewport);
  const clampedScroll = scrollTop === Infinity
    ? maxScroll
    : Math.max(0, Math.min(Number.isFinite(scrollTop) ? scrollTop : 0, maxScroll));
  const visibleCount = Math.ceil(safeViewport / safeRow);
  const firstVisible = Math.floor(clampedScroll / safeRow);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    paddingTop: start * safeRow,
    paddingBottom: (total - end) * safeRow,
    virtualized: true,
  };
}
