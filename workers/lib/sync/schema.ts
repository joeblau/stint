import type { Circuit, Driver } from "@stint/replay-core/types";

export const endpoints = [
  "sessions",
  "drivers",
  "location",
  "car_data",
  "position",
  "intervals",
  "laps",
  "stints",
  "pit",
  "race_control",
  "weather",
  "team_radio",
  "overtakes",
  "starting_grid",
  "session_result",
] as const;
export type Endpoint = (typeof endpoints)[number];
export const aliases: Record<string, string[]> = {
  barcelona: ["Catalunya", "Barcelona-Catalunya"],
  spielberg: ["Spielberg", "Red Bull Ring"],
  spafrancorchamps: ["Spa-Francorchamps", "Spa"],
  budapest: ["Hungaroring"],
  mexicocity: ["Mexico City", "Mexico"],
  interlagos: ["São Paulo", "Interlagos"],
  yasmarina: ["Yas Marina Circuit", "Yas Marina", "Abu Dhabi"],
  lusail: ["Lusail", "Losail"],
  austin: ["Austin", "Circuit of the Americas"],
  montreal: ["Montreal", "Montréal"],
  monaco: ["Monte Carlo"],
  sepang: ["Sepang", "Kuala Lumpur"],
  madrid: ["Madring", "Madrid"],
};

// Dates in the OpenF1 decoder are Unix seconds. Missing optional measurements
// are omitted, never coerced to zero (zero is a valid brake or RPM reading).
export interface Row {
  sessionKey: number;
  driverNumber: number;
  date: number;
  dateStart: number;
  dateEnd: number;
  year: number;
  circuitShortName: string;
  sessionName: string;
  isCancelled?: boolean;
  meetingKey?: number;
  fullName?: string;
  nameAcronym?: string;
  teamColour?: string;
  teamName?: string;
  x: number;
  y: number;
  speed?: number;
  throttle?: number;
  brake?: number;
  nGear?: number;
  rpm?: number;
  drs?: number;
  gapToLeader?: number | string;
  interval?: number | string;
  position?: number;
  lapNumber: number;
  lapDuration?: number;
  isPitOutLap?: boolean;
  durationSector1?: number;
  durationSector2?: number;
  durationSector3?: number;
  segmentsSector1?: number[];
  segmentsSector2?: number[];
  segmentsSector3?: number[];
  i1Speed?: number;
  i2Speed?: number;
  stSpeed?: number;
  lapStart?: number;
  tyreAgeAtStart?: number;
  compound?: string;
  laneDuration?: number;
  pitDuration?: number;
  stopDuration?: number;
  category?: string;
  message?: string;
  scope?: string;
  flag?: string;
  sector?: number;
  airTemperature?: number;
  trackTemperature?: number;
  humidity?: number;
  pressure?: number;
  windSpeed?: number;
  windDirection?: number;
  rainfall?: number;
  recordingUrl?: string;
  overtakingDriverNumber: number;
  overtakenDriverNumber: number;
  dsq?: boolean;
  dns?: boolean;
  dnf?: boolean;
  numberOfLaps?: number;
  points?: number;
}
const textKeys = new Set([
  "circuitShortName",
  "sessionName",
  "fullName",
  "nameAcronym",
  "teamColour",
  "teamName",
  "compound",
  "category",
  "message",
  "scope",
  "flag",
  "recordingUrl",
]);
const boolKeys = new Set(["isCancelled", "isPitOutLap", "dsq", "dns", "dnf"]);
const timestamped = new Set<Endpoint>([
  "location",
  "car_data",
  "position",
  "intervals",
  "pit",
  "race_control",
  "weather",
  "team_radio",
  "overtakes",
]);
const byDriver = new Set<Endpoint>([
  "drivers",
  "location",
  "car_data",
  "laps",
  "stints",
  "starting_grid",
  "session_result",
  "team_radio",
  "pit",
  "position",
  "intervals",
]);
export const rowLimits: Record<Endpoint, number> = {
  sessions: 2_000,
  drivers: 500,
  starting_grid: 500,
  session_result: 500,
  stints: 5_000,
  pit: 5_000,
  overtakes: 10_000,
  race_control: 10_000,
  team_radio: 10_000,
  weather: 10_000,
  laps: 10_000,
  position: 100_000,
  intervals: 100_000,
  car_data: 200_000,
  location: 500_000,
};
const positiveIntKeys = new Set(["sessionKey", "meetingKey", "year", "lapNumber", "lapStart", "sector"]);
const nonNegativeIntKeys = new Set([
  "driverNumber",
  "overtakingDriverNumber",
  "overtakenDriverNumber",
  "tyreAgeAtStart",
  "numberOfLaps",
]);
export function decode(endpoint: Endpoint, value: unknown): Row[] {
  if (!Array.isArray(value)) throw Error("Invalid OpenF1 " + endpoint + " response.");
  if (value.length > rowLimits[endpoint]) throw RangeError("OpenF1 " + endpoint + " response exceeds row limit.");
  const rows: Row[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, raw] of Object.entries(item)) {
      const field = key.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
      if (field === "date" || field === "dateStart" || field === "dateEnd") {
        if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) out[field] = Date.parse(raw) / 1000;
      } else if (textKeys.has(field)) {
        if (typeof raw === "string" && raw.trim()) out[field] = raw.trim();
      } else if (boolKeys.has(field)) {
        if (typeof raw === "boolean") out[field] = raw;
      } else if (/^segmentsSector[123]$/.test(field)) {
        if (Array.isArray(raw) && raw.length <= 1024)
          out[field] = raw.map((v) => (Number.isSafeInteger(v) && v > 0 ? v : 0));
      } else if (field === "rainfall" && typeof raw === "boolean") out[field] = +raw;
      else if ((field === "gapToLeader" || field === "interval") && typeof raw === "string") out[field] = raw;
      else if (positiveIntKeys.has(field)) {
        if (Number.isSafeInteger(raw) && (raw as number) > 0) out[field] = raw;
      } else if (nonNegativeIntKeys.has(field)) {
        if (Number.isSafeInteger(raw) && (raw as number) >= 0) out[field] = raw;
      } else if (field === "position") {
        if (Number.isSafeInteger(raw) && (raw as number) >= 1 && (raw as number) <= 24) out[field] = raw;
      } else if (typeof raw === "number" && Number.isFinite(raw)) out[field] = raw;
    }
    const row = out as unknown as Row;
    if (timestamped.has(endpoint) && !Number.isFinite(row.date)) continue;
    if (byDriver.has(endpoint) && (!Number.isSafeInteger(row.driverNumber) || row.driverNumber < 0)) continue;
    if (
      endpoint === "location" &&
      (!Number.isFinite(row.x) ||
        !Number.isFinite(row.y) ||
        !(row.x || row.y) ||
        !Number.isFinite(Math.fround(row.x)) ||
        !Number.isFinite(Math.fround(row.y)))
    )
      continue;
    if (
      endpoint === "sessions" &&
      !(
        Number.isSafeInteger(row.sessionKey) &&
        row.sessionKey > 0 &&
        Number.isFinite(row.dateStart) &&
        Number.isFinite(row.dateEnd) &&
        row.dateEnd > row.dateStart &&
        row.circuitShortName
      )
    )
      continue;
    if (endpoint === "laps" && !(Number.isSafeInteger(row.lapNumber) && row.lapNumber > 0)) continue;
    if (
      endpoint === "overtakes" &&
      ![row.overtakingDriverNumber, row.overtakenDriverNumber].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      continue;
    rows.push(row);
  }
  if (timestamped.has(endpoint)) rows.sort((a, b) => a.date - b.date);
  return rows;
}
const normalized = (value: string) =>
  value
    .normalize("NFD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
export function matches(row: Row, circuit: Circuit, year = 2026) {
  if (row.year !== year || row.sessionName !== "Race" || row.isCancelled) return false;
  if (
    ![circuit.id, circuit.title, ...(aliases[circuit.id] ?? [])].some(
      (c) => normalized(c) === normalized(row.circuitShortName),
    )
  )
    return false;
  if (!Number.isFinite(row.dateStart)) return false;
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: circuit.timeZone }).format(row.dateStart * 1000);
  if (!date.startsWith(year + "-")) return false;
  // The shipped calendar only supplies weekend dates for the canonical season.
  if (!circuit.startDate || !circuit.startDate.startsWith(year + "-")) return true;
  return date >= circuit.startDate && date <= circuit.endDate;
}
export function driverInfo(row: Row): Driver {
  return {
    id: row.nameAcronym || String(row.driverNumber),
    number: row.driverNumber,
    name: row.fullName || "Driver " + row.driverNumber,
    team: row.teamName ?? "",
    color: row.teamColour && /^[a-f\d]{6}$/i.test(row.teamColour) ? "#" + row.teamColour : "#A7A7A7",
  };
}
export function validateDrivers(drivers: Driver[]): Driver[] {
  const seenNumbers = new Set<number>();
  const seenIDs = new Map<string, number>();
  for (const driver of drivers) {
    if (!Number.isSafeInteger(driver.number) || driver.number < 0) {
      throw Error("Invalid OpenF1 driver number: " + driver.number + ".");
    }
    if (seenNumbers.has(driver.number)) {
      throw Error("Duplicate OpenF1 driver number #" + driver.number + ".");
    }
    seenNumbers.add(driver.number);
    const existing = seenIDs.get(driver.id);
    if (existing != null) {
      throw Error(
        'Duplicate OpenF1 driver ID "' + driver.id + '" for drivers #' + existing + " and #" + driver.number + ".",
      );
    }
    seenIDs.set(driver.id, driver.number);
  }
  return drivers;
}
