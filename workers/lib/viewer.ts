import type {
  Camera, Circuit, Lighting, RaceFrame, Replay, StandingColumn, Track, WeatherOverride,
} from "@stint/replay-core/types";
import type { WeatherSample } from "@stint/replay-core/events";
import type { FlyoverClock } from "@stint/scene/map/flight";

export interface Preferences {
  labels: boolean;
  followsHeading: boolean;
  tilt: boolean;
  satellite: boolean;
  carScale: number;
  autoHide: boolean;
  units: "km/h" | "mph";
  audio: boolean;
  soundtrack: boolean;
  volumes: { engine: number; radio: number; music: number };
  photorealReplay: boolean;
  reducedMotion: boolean;
  favorites: StandingColumn[];
  quality: "auto" | "high" | "low";
}

export type PreferencesPatch = Omit<Partial<Preferences>, "volumes"> & {
  volumes?: Partial<Preferences["volumes"]>;
};
export interface ViewProps {
  active: boolean;
  circuit: Circuit;
  track: Track;
  replay: Replay;
  /** React snapshot updated at 10 Hz. The rendering loop should call getFrame(). */
  frame: RaceFrame;
  getFrame(): RaceFrame;
  selectedDriverId: string;
  onSelectDriver(id: string): void;
  camera: Camera;
  playing: boolean;
  rate: number;
  follow: boolean;
  prefs: Preferences;
  lighting: Lighting;
  /** Normalized daylight (0 night, 1 day). */
  daylight: number;
  weather: WeatherSample | null;
  weatherOverride: WeatherOverride;
  controlsVisible: boolean;
  /** System and app settings combined. */
  reducedMotion: boolean;
  /** Milliseconds on the performance.now clock, or null outside a flyover. */
  flyoverStart: number | null;
  /** Shared playback position for the map pass and its controls. */
  flight?: FlyoverClock | null;
  overviewReset: number;
  onManualMove(): void;
  onFlyoverEnd(): void;
  onError(message: string): void;
  onReady(): void;
}
export interface HUDProps extends ViewProps {
  buffering: boolean;
  seekRevision?: number;
  onTogglePlay(): void;
  onSeek(time: number): void;
  onScrub(active: boolean): void;
  onRate(rate: number): void;
  onCamera(camera: Camera): void;
  onFollow(follow: boolean): void;
  onOverview(): void;
  onLighting(lighting: Lighting): void;
  onWeather(override: WeatherOverride): void;
  onPreferences(patch: PreferencesPatch): void;
  onInteracting(active: boolean): void;
  onSettings(): void;
}
