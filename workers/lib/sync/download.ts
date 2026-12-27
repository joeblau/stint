import type { Circuit, Driver, Track } from "@stint/replay-core/types";
import { calibrate, coverage, outline, validateDriverAlignment } from "./align";
import { canonicalStartingGrid, extras, filename, radioSamples, recording, type Feeds } from "./builder";
import { embargoError, OpenF1Client } from "./client";
import { defaultBudgets, type DownloadBudgets } from "./limits";
import { driverInfo, matches, validateDrivers, type Endpoint } from "./schema";

export async function downloadRace(
  circuit: Circuit,
  track: Track,
  year: number,
  client: OpenF1Client,
  progress: (progress: number, stage: string) => void,
  now = Date.now(),
  budgets: Partial<DownloadBudgets> = {},
) {
  const limits: DownloadBudgets = { ...defaultBudgets, ...budgets };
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
  const rawDrivers = await client.get("drivers", query);
  let grid: Driver[];
  try {
    grid = validateDrivers(rawDrivers.map(driverInfo));
  } catch (error) {
    client.signal.throwIfAborted();
    await client.invalidate("drivers", query);
    throw error;
  }
  const driverByNumber = new Map(grid.map((d) => [d.number, d]));
  const laps = (data.laps = await client.get("laps", query));
  for (const endpoint of ["position", "intervals", "stints"] as const)
    data[endpoint] = await client.get(endpoint, query);
  progress(0.06, "Downloading pits and starting grid…");
  await optional("pit", "pit stops");
  await optional("starting_grid", "starting grid");
  let startingGrid: Map<number, number>;
  try {
    startingGrid = canonicalStartingGrid(data.starting_grid);
  } catch (error) {
    client.signal.throwIfAborted();
    await client.invalidate("starting_grid", query);
    throw error;
  }
  delete data.starting_grid;

  let start = Infinity,
    end = session.dateEnd,
    totalLaps = 0;
  for (const x of laps) {
    if (x.lapNumber === 1 && x.dateStart && x.dateStart < start) start = x.dateStart;
    if (x.dateStart && x.lapDuration! > 0) {
      const lapEnd = x.dateStart + x.lapDuration!;
      if (lapEnd > end) end = lapEnd;
    }
    if (x.lapNumber > totalLaps) totalLaps = x.lapNumber;
  }
  let drivers = grid
    .map((driver) => ({ driver, laps: laps.filter((x) => x.driverNumber === driver.number) }))
    .filter((x) => x.laps.length)
    .sort((a, b) => b.laps.length - a.laps.length || a.driver.number - b.driver.number);
  if (!drivers.length || drivers.length > 24 || !(start < end && end - start <= 86400))
    throw Error("OpenF1 has no complete race timing yet.");
  const route = outline(track),
    recordings = [],
    skipped: string[] = [];
  let transform: ReturnType<typeof calibrate>;
  let totalTelemetryRows = 0;
  let totalSamples = 0;
  for (const [i, { driver, laps: driverLaps }] of drivers.entries()) {
    progress(
      0.1 + (0.68 * i) / drivers.length,
      "Downloading " + driver.name + " · " + (i + 1) + "/" + drivers.length,
    );
    const q = { ...query, driver_number: String(driver.number) },
      locations = await client.get("location", q);
    if (locations.some((r) => r.sessionKey !== session.sessionKey || r.driverNumber !== driver.number)) {
      await client.invalidate("location", q);
      throw Error("OpenF1 returned data for another session or driver.");
    }
    if ((totalTelemetryRows += locations.length) > limits.totalTelemetryLimit) {
      throw RangeError("OpenF1 race exceeds telemetry row budget.");
    }
    const valid = coverage(locations, driverLaps);
    let candidate = transform;
    if (valid && !candidate) candidate = calibrate(locations, driverLaps, route);
    const aligned = valid && !!candidate && validateDriverAlignment(locations, driverLaps, candidate, route);
    if (!aligned) {
      skipped.push("#" + driver.number);
      await client.invalidate("location", q);
      continue;
    }
    transform ??= candidate;
    const telemetry = await client.get("car_data", q);
    if (telemetry.some((r) => r.sessionKey !== session.sessionKey || r.driverNumber !== driver.number)) {
      await client.invalidate("car_data", q);
      throw Error("OpenF1 returned data for another session or driver.");
    }
    if ((totalTelemetryRows += telemetry.length) > limits.totalTelemetryLimit) {
      throw RangeError("OpenF1 race exceeds telemetry row budget.");
    }
    const entry = recording(driver, locations, telemetry, data, transform!, start, end, startingGrid);
    if (entry) {
      if ((totalSamples += entry.samples.length) > limits.totalSamplesLimit) {
        throw RangeError("OpenF1 race exceeds sample budget.");
      }
      recordings.push(entry);
    } else skipped.push("#" + driver.number);
  }
  // Release per-sample timing streams no longer needed once recordings are built.
  drivers = [];
  delete data.position;
  delete data.intervals;
  delete data.stints;
  delete data.pit;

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
  let audioBytes = 0;
  const radio = radioSamples(data.team_radio ?? [], start, end);
  for (const [i, row] of radio.entries()) {
    const remaining = limits.totalAudioLimit - audioBytes;
    if (remaining <= 0) break;
    progress(0.84 + (0.09 * i) / radio.length, "Downloading team radio · " + (i + 1) + "/" + radio.length);
    const name = filename(row, driverByNumber.get(row.driverNumber)?.id ?? String(row.driverNumber), i);
    try {
      const clip = await client.binary(row.recordingUrl!, remaining);
      if (audioBytes + clip.byteLength > limits.totalAudioLimit) continue;
      audio[name] = clip;
      audioBytes += clip.byteLength;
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
      totalLaps,
      startDate: new Date(start * 1000).toISOString(),
    },
  };
  return { saved, extras: extras(data, grid, start, end, names, startingGrid), audio, missing };
}
