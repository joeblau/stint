import type { RaceExtras } from "./events";

export type Vec3 = [number, number, number];
export type Source = 'historical' | 'preview' | 'demo' | 'live';
export type WeatherOverride = 'auto' | 'clear' | 'overcast' | 'lightRain' | 'heavyRain';
export type Lighting = 'raceTime' | 'day' | 'night';
export type Camera = 'map' | 'chase' | 'onboard' | 'aerial' | 'trackside' | 'rearQuarter' | 'film' | 'orbit';

export interface Driver {
  id: string;
  name: string;
  number: number;
  color: string;
  team: string;
}

export interface Circuit {
  id: string;
  title: string;
  subtitle: string;
  city: string;
  name: string;
  country: string;
  code: string;
  timeZone: string;
  /** Calendar dates in the circuit's local time zone, YYYY-MM-DD or empty for a demo. */
  startDate: string;
  endDate: string;
  /** Historical date for local solar lighting, independent of calendar membership. */
  referenceDate?: string;
  startHour: number | null;
  round: number;
  is2026: boolean;
  lat: number;
  lon: number;
  lapTime: number;
  length: number;
  venue: boolean;
}

export interface RoadPoint {
  /** Local meters, +X east, +Y up, +Z south. */
  x: number;
  y: number;
  z: number;
  /** Station in meters from the start of the closed route. */
  s: number;
  halfWidth: number;
  bank: number;
  /** Meters to the right of the centerline. */
  line: number;
  /** Target speed in m/s. */
  speed: number;
  leftY?: number;
  rightY?: number;
}

export interface Track {
  geographicOutline?: [number, number][];
  overpasses?: { gltfMeters: Vec3; yawDeg?: number; clearanceM?: number; deckDepthM?: number; spanM?: number; widthM?: number; confirmed?: boolean }[];
  id: string;
  origin: { lat: number; lon: number; latMetersPerDeg: number; lonMetersPerDeg: number };
  points: RoadPoint[];
  pit: Vec3[];
  pitWidth: number;
  length: number;
  cameras: { from: number; to: number; position: Vec3; fov: number }[];
  gridS: number;
  /** Starting boxes in grid order. Positive lateral offsets are to the right. */
  gridSlots?: { s: number; lateralM: number }[];
  timingS: number;
  gantryS: number;
  ceiling?: number;
  tunnels?: { from: number; to: number }[];
  decks?: { from: number; to: number; lower?: number }[];
  pitEntryS?: number;
  pitExitS?: number;
  roadSHA256?: string;
  lineSHA256?: string;
  kerbs?: { from: number; to: number; side: 'left' | 'right' }[];
}

export interface Film {
  start: number;
  title: string;
  hero: string;
  omitted: string[];
  firstEye: Vec3;
  secondEye: Vec3;
  longLens: number;
  broadcast: boolean;
  ceiling: number;
  orbit: number;
}

export type StandingColumn = 'time' | 'gap' | 'interval' | 'tyres' | 'sectors' | 'best' | 'pit' | 'diff' | 'laps';
export type Channel = 'speedKPH' | 'gear' | 'rpm' | 'throttle' | 'brake' | 'drs';
export type Provenance = 'recorded' | 'estimated' | 'derived' | 'simulated' | 'unknown';

export interface CarState {
  driver: Driver;
  /** Venue contact pose. Heading clockwise from north in degrees. Other angles in radians. */
  x: number;
  y: number;
  z: number;
  heading: number;
  pitch: number;
  roll: number;
  steering: number;
  /** Geographic replay pose in WGS84 and local survey meters. */
  lat: number;
  lon: number;
  mapX: number;
  mapZ: number;
  mapHeading: number;
  /** Total distance and current station, meters. */
  distance: number;
  s: number;
  inPit: boolean;
  visible: boolean;
  onCircuit?: boolean;
  wheelTravel?: readonly [number, number, number, number];
  yawRate?: number;
  lateral?: number;
  frontLeft?: number;
  frontRight?: number;
  lastLapColor?: 'best' | 'personal' | 'normal' | null;
  bestLapColor?: 'best' | 'normal' | null;
  pitStatus?: 'in' | 'out' | 'stopped' | null;
  lastStop?: number;
  completedLaps?: number;
  opacity: number;
  position: number;
  lap: number;
  speedKPH: number | null;
  gear: number | null;
  rpm: number | null;
  throttle: number | null;
  brake: number | null;
  drs: boolean | null;
  provenance: Partial<Record<Channel, Provenance>>;
  /** Timing values in seconds. Gaps may be strings such as "+1 LAP". */
  gap: number | string | null;
  interval: number | string | null;
  lastLap: number | null;
  bestLap: number | null;
  sectors: (number | null)[];
  sectorColors?: ('best' | 'personal' | 'normal' | null)[];
  tyre: string | null;
  tyreAge: number | null;
  pitStops: number | null;
  gridPosition: number | null;
}

export interface RaceFrame {
  time: number;
  lap: number;
  /** Ordered by classification. Select cars by driver ID, not index. */
  cars: CarState[];
}

export interface Replay {
  delayedStarters?: Readonly<Record<string, number>>;
  nativeMotion?: boolean;
  manifest?: import("./history/wire").ReplayManifest;
  source: Source;
  duration: number;
  firstPlaybackTime: number;
  totalLaps: number | null;
  drivers: Driver[];
  extras?: RaceExtras;
  film?: Film;
  startDate?: string;
  revision?: string;
  /** All public playback times in seconds. A cold seek yields null until ensure resolves. */
  sample(time: number): RaceFrame | null;
  ensure(time: number): Promise<void>;
  dispose(): void;
}
