import { grid } from "./catalog";
import type { Driver } from "./types";

export const teams = Array.from(new Set(grid.map(d => d.team)), name => {
  const drivers = grid.filter(d => d.team === name);
  return { name, drivers, color: drivers[0].color };
});
const names = teams.map(t => t.name.toLowerCase());
export function normalizeTeam(value = "") {
  const team = value.toLowerCase().replace(/ f1 team\b/g, "").trim();
  if (/\bred bull( racing)?\b/.test(team)) return "red bull racing";
  return names.find(n => (" " + team + " ").includes(" " + n + " ")) ?? team;
}

/** Resolve against the whole entry list before hiding pit, retired or omitted cars. */
export function modelAliases(entrants: readonly Pick<Driver, "id" | "team">[]): Record<string, string> {
  const free = grid.slice();
  const waiting = entrants.filter(({ id, team }) => {
    const name = normalizeTeam(team);
    const slot = free.findIndex(d => d.id === id && (!names.includes(name) || normalizeTeam(d.team) === name));
    if (slot < 0) return true;
    free.splice(slot, 1);
    return false;
  });
  const aliases = new Map<string, string>();
  for (const { id, team } of waiting.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    const slot = free.findIndex(d => normalizeTeam(d.team) === normalizeTeam(team));
    if (slot >= 0) aliases.set(id, free.splice(slot, 1)[0].id);
  }
  return Object.fromEntries(aliases);
}
export const Grid2026 = { drivers: grid, teams, modelAliases };
