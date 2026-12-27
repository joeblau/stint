"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { dataUrl } from "@stint/replay-core/assets";
import { attachMap } from "@stint/scene/map/controller";
import { mapAttribution, type MapCredits } from "@stint/scene/map/atlas";
import { mapSource } from "@stint/scene/map/document";
import type { ViewProps } from "@/lib/viewer";
import styles from "./MapView.module.css";

// Canvas2D can present before the dynamic import's stylesheet applies. Size
// the drawing and input layers together before the controller measures them.
const layer = { position: "absolute", inset: 0, width: "100%", height: "100%" } as const;
const inputLayer = { ...layer, touchAction: "none" } as const;

export default function MapView(props: ViewProps) {
  const { track, replay, controlsVisible, flyoverStart, prefs } = props;
  const creditId = useId();
  const latest = useRef(props);
  const host = useRef<HTMLDivElement>(null);
  const background = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const compass = useRef<SVGSVGElement>(null);
  const map = useRef<ReturnType<typeof attachMap> | null>(null);
  const [atlas, setAtlas] = useState<MapCredits | null | undefined>();
  const [available, setAvailable] = useState(true);
  const atlasId = atlas && mapSource(track)?.id;
  const credits = mapAttribution(atlas, props.circuit.venue, prefs.satellite);
  const show = controlsVisible && flyoverStart === null;
  useEffect(() => {
    latest.current = props;
    map.current?.setActive(props.active);
    map.current?.invalidate();
  }, [props]);
  useEffect(() => {
    setAtlas(undefined);
    setAvailable(true);
    const active = attachMap(
      {
        host: host.current!,
        background: background.current!,
        overlay: overlay.current!,
        compass: compass.current!,
      },
      () => latest.current,
      setAtlas,
      setAvailable,
    );
    active.setActive(latest.current.active);
    map.current = active;
    return () => {
      active.dispose();
      map.current = null;
    };
  }, [track, replay]);
  return (
    <div className={styles.map} style={layer} data-testid="race-map" data-circuit={track.id}>
      <canvas ref={background} className={styles.surface} style={layer} aria-hidden />
      <div ref={host} className={styles.basemap} style={layer} aria-hidden />
      <div className={styles.shade} style={layer} aria-hidden />
      <canvas
        ref={overlay}
        className={styles.overlay}
        style={inputLayer}
        tabIndex={0}
        role="region"
        aria-label={props.circuit.title + " circuit map"}
        aria-description="Select a driver on the map or in the standings. Drag or use W A S D to pan. Shift and drag to turn or tilt. Pinch, scroll, or use plus and minus to zoom. N resets north."
      />
      <div className={styles.tools} role="group" aria-label="Map controls" hidden={!show}>
        <button onClick={() => map.current?.north()} title="Reset north" aria-label="Reset north">
          <svg ref={compass} viewBox="0 0 24 24" width="23" height="23" aria-hidden>
            <path fill="#ff524d" d="M12 1 17 12 12 10.5 7 12Z" />
            <path fill="#edf1f4" d="M12 23 7 12 12 13.5 17 12Z" />
          </svg>
        </button>
        <button onClick={() => map.current?.zoom(1.5)} title="Zoom map in" aria-label="Zoom map in">
          <Plus size={16} />
        </button>
        <button onClick={() => map.current?.zoom(1 / 1.5)} title="Zoom map out" aria-label="Zoom map out">
          <Minus size={16} />
        </button>
      </div>
      {prefs.satellite && atlas !== undefined && !available && (
        <span className={styles.unavailable} role="status">
          Aerial imagery unavailable
        </span>
      )}
      {credits.summary && (
        <>
          <button className={styles.credits} popoverTarget={creditId}>
            {credits.summary}
          </button>
          <div id={creditId} popover="auto" className={styles.attribution}>
            {atlas && (
              <>
                <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
                  OpenStreetMap
                </a>
                {" · "}
                {props.circuit.venue ? (
                  <a
                    href="https://docs.overturemaps.org/attribution/"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Overture Maps Foundation
                  </a>
                ) : (
                  <a href="https://openfreemap.org/" target="_blank" rel="noopener noreferrer">
                    OpenFreeMap
                  </a>
                )}
                {" · "}
                <a
                  href="https://opendatacommons.org/licenses/odbl/1-0/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  ODbL 1.0
                </a>
              </>
            )}
            {credits.provider && <p>{credits.provider}</p>}
            {credits.sources && <p>{credits.sources}</p>}
            {credits.aerial && <p>{credits.aerial}</p>}
            {atlasId && (
              <a href={dataUrl(`maps/${atlasId}.json`)} target="_blank" rel="noopener noreferrer">
                Download map data
              </a>
            )}
            <p>
              <a href="/stint/credits/notices.txt" target="_blank" rel="noopener noreferrer">
                Third-party notices
              </a>
            </p>
            <button popoverTarget={creditId} popoverTargetAction="hide">
              Close
            </button>
          </div>
        </>
      )}
    </div>
  );
}
