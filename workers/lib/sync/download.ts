import type { Circuit, Track } from "@stint/replay-core/types";
import { calibrate, coverage, outline } from "./align";
import { extras, filename, radioSamples, recording, type Feeds } from "./builder";
import { embargoError, OpenF1Client } from "./client";
import { driverInfo, matches, type Endpoint } from "./schema";

export async function downloadRace(
  circuit: Circuit,
  track: Track,
  year: number,
  client: OpenF1Client,
  progress: (progress: number, stage: string) => void,
  now = Date.now(),
) {
  progress(0, "Finding race…");
  const sessions = (await client.get("sessions", { year: String(year), session_name: "Race" })).filter((s) =>
    matches(s, circuit, year),
  );
  if (sessions.length !== 1) throw Error("No matching OpenF1 race for " + circuit.title + " in " + year + ".");
  const session = sessions[0];
  if (now / 1000 < session.dateEnd + 1800) throw Error(embargoError);
  const query = { session_key: String(session.sessionKey) },
    data: Feeds = {};
  // A successful empty stream (for example no overtakes) is distinct from
  // a failed request. Keep only display labels, never upstream error bodies.
  const missing: string[] = [];
  const optional = async (endpoint: Endpoint, label: string) => {
    try {
      data[endpoint] = await client.get(endpoint, query);
    } catch {
      client.signal.throwIfAborted();
      missing.push(label);
    }
  };
  progress(0.02, "Downloading race timing…");
  const grid = (await client.get("drivers", query)).map(driverInfo);
  const laps = (data.laps = await client.get("laps", query));
  for (const endpoint of ["position", "intervals", "stints"] as const)
    data[endpoint] = await client.get(endpoint, query);
  progress(0.06, "Downloading pits and starting grid…");
  await optional("pit", "pit stops");
  await optional("starting_grid", "starting grid");
  const start = Math.min(...laps.filter((x) => x.lapNumber === 1 && x.dateStart).map((x) => x.dateStart));
  const end = Math.max(
    session.dateEnd,
    ...laps.filter((x) => x.dateStart && x.lapDuration! > 0).map((x) => x.dateStart + x.lapDuration!),
  );
  const drivers = [...new Map(grid.map((d) => [d.number, d])).values()]
    .map((driver) => ({ driver, laps: laps.filter((x) => x.driverNumber === driver.number) }))
    .filter((x) => x.laps.length)
    .sort((a, b) => b.laps.length - a.laps.length || a.driver.number - b.driver.number);
  if (!drivers.length || drivers.length > 24 || !(start < end && end - start <= 86400))
    throw Error("OpenF1 has no complete race timing yet.");
  const route = outline(track),
    recordings = [],
    skipped: string[] = [];
  let transform: ReturnType<typeof calibrate>;
  for (const [i, { driver, laps }] of drivers.entries()) {
    progress(
      0.1 + (0.68 * i) / drivers.length,
      "Downloading " + driver.name + " · " + (i + 1) + "/" + drivers.length,
    );
    const q = { ...query, driver_number: String(driver.number) },
      locations = await client.get("location", q);
    const valid = coverage(locations, laps);
    if (valid) transform ??= calibrate(locations, laps, route);
    if (!valid || !transform) {
      skipped.push("#" + driver.number);
      await client.invalidate("location", q);
      continue;
    }
    const entry = recording(driver, locations, await client.get("car_data", q), data, transform, start, end);
    if (entry) recordings.push(entry);
    else skipped.push("#" + driver.number);
  }
  if (!recordings.length) throw Error("No complete location feed could be aligned with " + circuit.title + ".");
  if (skipped.length) missing.push("positions for " + skipped.join(", "));
  progress(0.79, "Downloading race control and weather…");
  await optional("race_control", "race control");
  await optional("weather", "weather");
  progress(0.82, "Downloading overtakes and results…");
  await optional("overtakes", "overtakes");
  await optional("session_result", "race results");
  await optional("team_radio", "team radio");
  const audio: Record<string, ArrayBuffer> = {},
    names = new Map<string, string>();
  const radio = radioSamples(data.team_radio ?? [], start, end);
  for (const [i, row] of radio.entries()) {
    progress(0.84 + (0.09 * i) / radio.length, "Downloading team radio · " + (i + 1) + "/" + radio.length);
    const name = filename(row, grid.find((d) => d.number === row.driverNumber)?.id ?? String(row.driverNumber), i);
    try {
      audio[name] = await client.binary(row.recordingUrl!);
      names.set(row.recordingUrl!, name);
    } catch {
      client.signal.throwIfAborted();
    }
  }
  const failed = radio.length - Object.keys(audio).length;
  if (failed) missing.push(radio.length === 1 ? "1 radio clip" : failed + " of " + radio.length + " radio clips");
  client.signal.throwIfAborted();
  const saved = {
    version: 1,
    circuitID: circuit.id,
    year,
    sessionKey: session.sessionKey,
    downloadedAt: new Date(now).toISOString(),
    replay: {
      version: 1,
      title: (circuit.name || circuit.title) + " " + year,
      circuit: route,
      recordings: recordings.sort((a, b) => (a.gridPosition ?? 99) - (b.gridPosition ?? 99)),
      totalLaps: Math.max(...laps.map((x) => x.lapNumber)),
      startDate: new Date(start * 1000).toISOString(),
    },
  };
  return { saved, extras: extras(data, grid, start, end, names), audio, missing };
}
