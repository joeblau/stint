import { season } from "./catalog";
import type { Circuit } from "./types";

type Weekend = Pick<Circuit, "startDate" | "endDate">;
const localDays = new Map<string, Intl.DateTimeFormat>();
const monthNames = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function monthName(month: number) {
  return monthNames[month - 1];
}

export function dateLabel({ startDate, endDate }: Weekend) {
  if (!startDate || !endDate) return "";
  const [, startMonth, startDay] = startDate.split("-").map(Number);
  const [, endMonth, endDay] = endDate.split("-").map(Number);
  const end = `${endDay} ${monthName(endMonth).slice(0, 3)}`;
  if (startDate === endDate) return end;
  if (startMonth === endMonth) return `${startDay}–${end}`;
  return `${startDay} ${monthName(startMonth).slice(0, 3)}–${end}`;
}

/** Compare civil dates at the circuit, including the final day of a weekend. */
export function weekendStatus(race: Weekend & Pick<Circuit, "timeZone">, now: number) {
  if (!race.startDate || !race.endDate) return null;
  let format = localDays.get(race.timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone: race.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    localDays.set(race.timeZone, format);
  }
  const [day, month, year] = format.format(now).split("/");
  const today = `${year}-${month}-${day}`;
  if (today > race.endDate) return "Completed";
  return today < race.startDate ? "Upcoming" : "Race weekend";
}

/** Month numbers are 1–12. The ISO keys stay local regardless of the user's time zone. */
export function monthGrid(year: number, month: number, season: Circuit[]) {
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const offset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  return Array.from({ length: offset + days }, (_, index) => {
    const day = index + 1 - offset;
    if (day <= 0) return null;
    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const race = season.find(({ startDate, endDate }) => startDate <= date && date <= endDate);
    return { day, date, race };
  });
}

export function findCircuits(circuits: Circuit[], query: string) {
  const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const tokens = query.trim().split(/\s+/).map(normalize);
  return circuits.filter(circuit => {
    const value = [circuit.name, circuit.country, circuit.city, circuit.code, circuit.id,
      circuit.title, circuit.subtitle].map(normalize).join(" ");
    return tokens.every(token => value.includes(token));
  });
}

export { dateLabel as weekendDates };

export function includesDay({ startDate, endDate }: Weekend, month: number, day: number) {
  const md = (date: string) => Number(date.slice(5, 7)) * 100 + Number(date.slice(8));
  const key = month * 100 + day;
  return Boolean(startDate && endDate) && key >= md(startDate) && key <= md(endDate);
}

export function isCompleted(race: Weekend & Pick<Circuit, "timeZone">, now = Date.now()) {
  return weekendStatus(race, now) === "Completed";
}

export function nextRace(now = Date.now(), races: readonly Circuit[] = season) {
  return races.find(circuit => circuit.round > 0 && !isCompleted(circuit, now)) ?? null;
}

export function racePackEligibility(circuit: Circuit, now: number | null, available: Record<string, unknown>, sessionEnd?: number) {
  if (available[circuit.id]) return true;
  if (now === null || !circuit.round) return false;
  return sessionEnd == null ? isCompleted(circuit, now) : now >= sessionEnd + 30 * 60 * 1000;
}
