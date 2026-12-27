import { useEffect, useState, type ReactNode } from "react";
import {
  Aperture, Camera as CameraIcon, Check, Clock3, Crosshair, Eye, EyeOff, Film, Focus, Gauge,
  Layers, Globe, Map as MapIcon, Maximize, Moon, MoveUpRight, Orbit, Sun, Video,
} from "lucide-react";
import type { Camera, Lighting } from "@stint/replay-core/types";
import type { HUDProps } from "@/lib/viewer";
import { EventControls } from "../events";
import { Panel } from "./Panel";
import { lightingTimeLabel } from "@stint/replay-core/sun";
import s from "./Controls.module.css";

const cameras = {
  map: { name: "Race map", Icon: MapIcon },
  chase: { name: "Chase", Icon: Video },
  onboard: { name: "Onboard", Icon: Gauge },
  trackside: { name: "Trackside", Icon: Focus },
  aerial: { name: "Aerial", Icon: Orbit },
  rearQuarter: { name: "Rear quarter", Icon: MoveUpRight },
  orbit: { name: "Free orbit", Icon: Globe },
  film: { name: "Circuit film", Icon: Film },
} satisfies Record<Camera, { name: string; Icon: typeof Film }>;

const lights = {
  raceTime: { name: "Race time", Icon: Clock3 },
  day: { name: "Day", Icon: Sun },
  night: { name: "Night", Icon: Moon },
} satisfies Record<Lighting, { name: string; Icon: typeof Sun }>;

export type RailPanel = "camera" | "lighting" | "appearance" | null;
type RailProps = HUDProps & { panel: RailPanel; onPanel(panel: RailPanel): void };

function Choice({ children, selected, onClick, testId }: { testId?: string; children: ReactNode; selected: boolean; onClick(): void }) {
  return (
    <button type="button" className={s.choice} data-testid={testId} aria-pressed={selected} onClick={onClick}>
      {children}
      {selected && <Check size={15} aria-hidden />}
    </button>
  );
}

function Appearance({ prefs, onPreferences, onOverview }: HUDProps) {
  return (
    <>
      <div className={s.layerSwitch} role="group" aria-label="Base map">
        <button type="button" aria-pressed={!prefs.satellite} onClick={() => onPreferences({ satellite: false })}>Map</button>
        <button type="button" aria-pressed={prefs.satellite} onClick={() => onPreferences({ satellite: true })}>Satellite</button>
      </div>
      <Choice selected={prefs.labels} onClick={() => onPreferences({ labels: !prefs.labels })}>Driver labels</Choice>
      <Choice selected={prefs.tilt} onClick={() => onPreferences({ tilt: !prefs.tilt })}>Tilt map</Choice>
      <Choice selected={prefs.followsHeading} onClick={() => onPreferences({ followsHeading: !prefs.followsHeading })}>
        Rotate with followed driver
      </Choice>
      <label className={s.carSize}>
        <span>Car size <b>{prefs.carScale.toFixed(1)}×</b></span>
        <input type="range" min="0.6" max="2" step="0.1" aria-label="Car size" aria-valuetext={prefs.carScale.toFixed(1) + "×"} value={prefs.carScale}
          onChange={(event) => onPreferences({ carScale: event.currentTarget.valueAsNumber })} />
      </label>
      <button type="button" className={s.choice} onClick={onOverview}><Maximize size={16} />Frame circuit</button>
    </>
  );
}

export function CameraLabel({ camera, onPanel, replay, panel }: RailProps) {
  const [backend, setBackend] = useState("");
  useEffect(() => {
    const update = (e: Event) => setBackend((e as CustomEvent<string>).detail);
    setBackend(document.querySelector<HTMLCanvasElement>("[data-venue] canvas[data-backend]")?.dataset.backend ?? "");
    window.addEventListener("stint:backend", update);
    return () => window.removeEventListener("stint:backend", update);
  }, [camera === "map"]);
  if (camera === "map") return null;
  const { name, Icon } = cameras[camera];
  return (
    <button type="button" className={s.label} data-testid="camera-menu" aria-haspopup="dialog" aria-expanded={panel === "camera"} aria-description="Choose camera" title="Choose camera" onClick={() => onPanel("camera")}>
      <Icon size={15} />{backend === "webgpu" ? "WebGPU · " : backend === "webgl2" ? "WebGL2 · " : ""}{camera === "film" ? replay.film?.title ?? name : name}
    </button>
  );
}

export function ControlRail(props: RailProps) {
  const {
    panel, onPanel, prefs, camera, lighting, follow, circuit, reducedMotion,
    onCamera, onOverview, onFollow, onLighting, onPreferences, onSettings,
  } = props;
  const map = camera === "map";
  const Light = lights[lighting].Icon;
  const cycle: Camera[] = ["chase", "onboard", "trackside", "aerial", "rearQuarter"];
  const next = cycle[(cycle.indexOf(camera) + 1) % cycle.length];
  function selectCamera(key: Camera) {
    onPanel(null);
    onCamera(key);
  }
  return (
    <div className={s.rail} role="group" aria-label="Race view controls">
      <div className={s.group}>
        {circuit.venue ? (
          <button type="button" data-testid="miami-race-view" data-tinted={map && !follow}
            onClick={() => selectCamera(map ? "chase" : "map")}
            aria-label={map ? "Open 3D race view" : "Return to map"}
            title={map ? "Open 3D race view" : "Return to map"}>
            <span data-testid="race-view">{map ? <Video /> : <MapIcon />}</span>
          </button>
        ) : (
          <button type="button" disabled aria-label="3D venue unavailable for archive circuit"
            title="3D venue unavailable for archive circuit">
            <Video />
          </button>
        )}
        {map ? <>
          <button type="button" data-testid="follow-toggle" aria-pressed={follow}
            aria-label={follow ? "Zoom out" : "Follow car"} title={follow ? "Zoom out" : "Follow car"}
            data-solid={follow} onClick={() => follow ? onOverview() : onFollow(true)}>
            {follow ? <Maximize /> : <Crosshair />}
          </button>
          <button type="button" aria-label="Toggle map tilt" title={prefs.tilt ? "Flatten map" : "Tilt map"}
            aria-pressed={prefs.tilt} onClick={() => onPreferences({ tilt: !prefs.tilt })}>
            <span className={s.mode}>{prefs.tilt ? "2D" : "3D"}</span>
          </button>
        </> : <>
          <button type="button" aria-label="Switch camera" aria-description={"Switch to " + cameras[next].name} title={"Switch to " + cameras[next].name} data-testid="miami-camera" data-solid="true"
            onClick={() => selectCamera(next)}>
            <CameraIcon />
          </button>
          {!reducedMotion && props.replay.film && <button type="button" aria-label={camera === "film" ? "Replay circuit film" : "Play circuit film"}
            title={camera === "film" ? "Replay circuit film" : "Play 30-second circuit film"}
            aria-pressed={camera === "film"} onClick={() => selectCamera("film")}>
            <Film />
          </button>}
        </>}
      </div>
      <div className={s.group}><EventControls /></div>
      <div className={s.group}>
        {map
          ? <button type="button" aria-label="Map appearance" title="Map appearance" aria-haspopup="dialog"
              aria-expanded={panel === "appearance"} onClick={() => onPanel("appearance")}>
              <Layers />
            </button>
          : <button type="button" aria-label="Display settings" title="Display settings" onClick={onSettings}>
              <Aperture />
            </button>}
        <button type="button" aria-label="Map lighting" aria-description={lights[lighting].name} title={"Lighting · " + lights[lighting].name}
          aria-expanded={panel === "lighting"} aria-haspopup="dialog" onClick={() => onPanel("lighting")}>
          <Light />
        </button>
        <button type="button" aria-label="Auto-hide HUD" data-testid="hud-auto-hide" aria-pressed={prefs.autoHide}
          title={prefs.autoHide ? "Keep controls visible" : "Hide controls after five seconds"}
          onClick={() => onPreferences({ autoHide: !prefs.autoHide })}>
          {prefs.autoHide ? <EyeOff /> : <Eye />}
        </button>
      </div>
      {panel && (
        <Panel title={panel === "camera" ? "Camera" : panel === "appearance" ? "Map appearance" : "Lighting"}
          position={panel} onClose={() => onPanel(null)}>
          {panel === "appearance" && <Appearance {...props} onOverview={() => { onOverview(); onPanel(null); }} />}
          {panel === "camera" && (Object.keys(cameras) as Camera[]).map((key) => {
            if (key === "film" && (reducedMotion || !props.replay.film)) return null;
            const { name, Icon } = cameras[key];
            return <Choice key={key} selected={camera === key} onClick={() => selectCamera(key)}>
              <Icon size={17} />{name}
            </Choice>;
          })}
          {panel === "lighting" && <>
            {(Object.keys(lights) as Lighting[]).map((key) => {
              const { name, Icon } = lights[key];
              return <Choice key={key} selected={lighting === key} testId={"lighting-" + name} onClick={() => onLighting(key)}>
                <Icon size={17} />{name}
              </Choice>;
            })}
            {lighting === "raceTime" && <p className={s.hint}>{lightingTimeLabel(circuit, props.frame.time, props.replay.startDate)}</p>}
          </>}
        </Panel>
      )}
    </div>
  );
}
