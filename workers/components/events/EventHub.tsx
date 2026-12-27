"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Car, ChevronRight, Flag, Gauge, Radio, ShieldCheck, TriangleAlert } from "lucide-react";
import { activeRadioAt, isStartingRed, trackStatusAt } from "@stint/replay-core/events";
import type { HUDProps } from "@/lib/viewer";
import { Panel } from "../hud/Panel";
import { RaceControlPanel } from "./RaceControl";
import { appearance, flagDetail, flagTitle } from "./inspector";
import { RadioPanel, useRadio } from "./TeamRadio";
import { conditions, WeatherPanel } from "./Weather";
import { weatherDay } from "./weatherMath";
import s from "./Events.module.css";

const titles = { control: "Race control", radio: "Team radio", weather: "Track weather" };
type OpenPanel = keyof typeof titles | null;
interface ContextValue {
  hud: HUDProps;
  panel: OpenPanel;
  show: (panel: OpenPanel) => void;
  status: ReturnType<typeof trackStatusAt>;
  radio: ReturnType<typeof useRadio>;
}

const Context = createContext<ContextValue | null>(null);
function useEvents() {
  const context = useContext(Context);
  if (!context) throw new Error("Race event controls require EventProvider");
  return context;
}

export function EventProvider({ children, onOpenChange, ...hud }: HUDProps & {
  children: ReactNode;
  onOpenChange: (open: boolean) => void;
}) {
  const [panel, show] = useState<OpenPanel>(null);
  const status = trackStatusAt(hud.replay.extras, hud.frame.time);
  const radio = useRadio(hud);
  useEffect(() => { onOpenChange(panel != null); }, [panel, onOpenChange]);
  useEffect(() => { show(null); }, [hud.replay]);

  return <Context.Provider value={{ hud, panel, show, status, radio }}>{children}</Context.Provider>;
}

/** Placed inside the same control rail as the camera and lighting buttons. */
export function EventControls() {
  const { hud, panel, show, status, radio } = useEvents();
  const { replay, frame, onWeather, onSelectDriver, weather, weatherOverride, onSeek } = hud;
  const stop = radio.stop;
  const day = weatherDay(hud);
  const { icon: WeatherIcon, label: weatherLabel } = conditions({ weather, weatherOverride, day });
  const radioSignal = !!radio.current || !!activeRadioAt(replay.extras, frame.time);
  const descriptions = {
    radio: radio.current ? "Playing a call" : radioSignal ? "Radio call available" : undefined,
    weather: weatherLabel + (weatherOverride === "auto" ? "" : ", manual override"),
    control: (status.hasFlagFeed ? flagTitle(status.flag, status.sectors) : "No flag feed") + (replay.manifest?.verified ? ", verified race pack" : ""),
  };
  const buttons = [
    { id: "radio", Icon: Radio, signal: radioSignal ? "radio" : undefined },
    { id: "weather", Icon: WeatherIcon, signal: weatherOverride !== "auto" || (weather?.rainfall ?? 0) > 0.01 ? "weather" : undefined },
    { id: "control", Icon: replay.manifest?.verified ? ShieldCheck : Flag, signal: status.flag === "green" ? undefined : status.flag },
  ] as const;
  const seek = useCallback((time: number) => {
    stop();
    onSeek(time);
    show(null);
  }, [stop, onSeek, show]);
  return (
    <>
      {buttons.map(({ id, Icon, signal }) => (
        <button type="button" key={id} title={titles[id]} aria-label={titles[id]} aria-description={descriptions[id]}
                data-testid={id === "control" ? "race-pack-toggle" : id === "radio" ? "team-radio-toggle" : "weather-toggle"} aria-haspopup="dialog" aria-expanded={panel === id}
                className={s.trigger} onClick={() => show(panel === id ? null : id)}>
          <Icon aria-hidden />
          {signal && <i className={s.dot} data-flag={signal} aria-hidden />}
        </button>
      ))}
      {panel && (
        <Panel title={titles[panel]} position={panel} onClose={() => show(null)}>
          {panel === "control" && <RaceControlPanel replay={replay} frame={frame} prefs={hud.prefs} flag={status.flag} hasFlagFeed={status.hasFlagFeed} onSeek={seek} />}
          {panel === "radio" && <RadioPanel replay={replay} frame={frame} radio={radio} selectedDriverId={hud.selectedDriverId}
                                           onSeek={seek} onSelectDriver={onSelectDriver} />}
          {panel === "weather" && <WeatherPanel weather={weather} weatherOverride={weatherOverride}
                                               hasFeed={!!replay.extras?.weather.length} day={day} onWeather={onWeather} />}
        </Panel>
      )}
    </>
  );
}

export function RaceEvents() {
  const { hud, status, show } = useEvents();
  const { replay, seekRevision, reducedMotion, playing, frame } = hud;
  const { flag, sectors } = status;
  const starting = isStartingRed(replay.extras, frame.time);
  const button = useRef<HTMLButtonElement>(null);
  // Retain an expired steward message only during uninterrupted forward playback.
  const [previous, retain] = useState<{
    replay: HUDProps["replay"]; seekRevision?: number; message: NonNullable<typeof status.latest>;
  } | null>(null);
  const recent = !starting && flag === "green" && playing && !reducedMotion;
  const exiting = recent && !status.latest && previous?.replay === replay &&
    previous.seekRevision === seekRevision && frame.time > previous.message.time + 25;
  useEffect(() => {
    if (!recent || (!status.latest && !exiting)) retain(null);
    else if (status.latest) retain({ replay, seekRevision, message: status.latest });
  }, [recent, replay, seekRevision, status.latest, exiting]);
  const latest = exiting ? previous.message : status.latest;
  const identity = [flag, sectors.join(","), latest?.id].join("|");
  useLayoutEffect(() => {
    if (!button.current || reducedMotion) return;
    const animation = button.current.animate([
      { opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "scale(1)" },
    ], { duration: 220, easing: "ease-in-out", direction: exiting ? "reverse" : "normal", fill: exiting ? "forwards" : "none" });
    if (exiting) animation.onfinish = () => retain(null);
    return () => animation.cancel();
  }, [identity, exiting, starting, reducedMotion]);
  if (starting) {
    return (
      <div role="img" aria-label="Starting lights red" className={s.lights}>
        <i /><i /><i /><i /><i />
      </div>
    );
  }
  const alert = flag !== "green";
  if (!alert && !latest) return null;
  const chip = !alert && latest ? appearance(latest) : null;
  const label = chip?.label ?? flagTitle(flag, sectors);
  const detail = flagDetail(flag, latest);
  const Icon = flag === "safetyCar" ? Car : flag === "virtualSafetyCar" ? Gauge : flag === "doubleYellow" ? TriangleAlert : Flag;
  const abbreviation = flag === "safetyCar" ? "SC" : flag === "virtualSafetyCar" ? "VSC" : null;
  return (
    <button ref={button} type="button" className={s.banner} aria-haspopup="dialog" data-testid="race-control-banner"
            aria-hidden={exiting} inert={exiting}
            data-flag={flag} title={[label, detail].filter(Boolean).join(" · ")} onClick={() => show("control")}>
      {chip ? <i className={s.eventDot} style={{ backgroundColor: chip.color }} data-type={label} aria-hidden />
        : flag === "chequered" ? <i className={s.chequered} aria-hidden /> : <Icon size={13} aria-hidden />}
      {abbreviation && <b>{abbreviation}</b>}
      <strong data-type={label} style={{ backgroundColor: chip?.color }}>{label}</strong>
      {chip && latest?.lapNumber != null && <time>L{latest.lapNumber}</time>}
      {detail && <span>{detail}</span>}
      <ChevronRight size={13} aria-hidden />
    </button>
  );
}
