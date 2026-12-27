"use client";

import { useCallback, useEffect, useState } from "react";
import type { HUDProps } from "@/lib/viewer";
import { EventProvider, RaceEvents } from "./events";
import { CameraLabel, ControlRail, type RailPanel } from "./hud/ControlRail";
import { Provenance } from "./sync/Provenance";
import { Player } from "./hud/Player";
import { Standings } from "./hud/Standings";
import { Telemetry } from "./hud/Telemetry";
import s from "./RaceHUD.module.css";

export default function RaceHUD(props: HUDProps) {
  const {
    frame, prefs, controlsVisible, onPreferences, onInteracting, onScrub, selectedDriverId, reducedMotion,
  } = props;
  const [eventsOpen, setEventsOpen] = useState(false);
  const [towerOpen, setTowerOpen] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [panel, onPanel] = useState<RailPanel>(null);
  const active = eventsOpen || towerOpen || scrubbing || panel !== null;
  const selected = frame.cars.find((car) => car.driver.id === selectedDriverId);
  const scrub = useCallback((value: boolean) => {
    setScrubbing(value);
    onScrub(value);
  }, [onScrub]);

  useEffect(() => {
    onInteracting(active);
    return () => { if (active) onInteracting(false); };
  }, [active, onInteracting]);

  const filmHidden = !controlsVisible && props.camera === "film";
  return (
    <EventProvider {...props} onOpenChange={setEventsOpen}>
      <div className={s.hud} data-motion={!reducedMotion} data-hidden={!controlsVisible}>
        <div className={s.banner} aria-live={scrubbing ? "off" : "polite"} aria-atomic="true" inert={filmHidden} aria-hidden={filmHidden}><RaceEvents /></div>
        <div className={s.controls} inert={!controlsVisible} aria-hidden={!controlsVisible}>
          <Standings {...props} scrubbing={scrubbing} onOpenChange={setTowerOpen} />
          {selected && <Telemetry key={selectedDriverId} car={selected} prefs={prefs} onPreferences={onPreferences} replay={props.replay} reducedMotion={reducedMotion || scrubbing} />}
          <div className={s.bottom}>
            <Provenance replay={props.replay} time={frame.time} liveOnly />
            <CameraLabel {...props} panel={panel} onPanel={onPanel} />
            <Player {...props} onScrub={scrub} />
          </div>
          <ControlRail {...props} panel={panel} onPanel={onPanel} />
        </div>
      </div>
    </EventProvider>
  );
}
