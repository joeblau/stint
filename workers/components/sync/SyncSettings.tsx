"use client";
import { useEffect, useRef, useState } from "react";
import type { Circuit, Source } from "@stint/replay-core/types";
import type { Player } from "@/lib/player";
import { authorizeLive } from "@/lib/sync/access";
import { HistoricalDownload } from "./HistoricalDownload";
import styles from "./Sync.module.css";

export function SyncSettings({
  circuit,
  player,
  onOpen,
}: {
  circuit: Circuit;
  player?: Player;
  onOpen(c: Circuit, s: Source, y: number): void;
}) {
  const currentYear = new Date().getFullYear();
  const latestYear = Math.max(2026, currentYear);
  const storedYear = player?.replay.manifest?.year ?? 2026;
  const [year, setYear] = useState(storedYear >= 2023 && storedYear <= latestYear ? storedYear : 2026);
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState("");
  const [, redraw] = useState(0);
  const token = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = token.current;
    const clear = () => {
      if (input) input.value = "";
      setEnabled(false);
    };
    window.addEventListener("pagehide", clear);
    window.addEventListener("popstate", clear);
    clear();
    return () => {
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("popstate", clear);
      if (input) input.value = "";
    };
  }, [circuit.id]);
  const live = player?.live;
  const adjust = (value: number | null) => {
    player?.syncLive(value);
    redraw((n) => n + 1);
  };
  return (
    <div className={styles.stack}>
      <h3>Live timing · {circuit.title}</h3>
      {live && player ? (
        <>
          <label>
            Broadcast delay · {live.manual == null ? "Auto · " : ""}
            {live.delay.toFixed(1)} s
            <input
              type="range"
              min={0}
              max={120}
              step={0.5}
              value={live.delay}
              onChange={(e) => adjust(Number(e.target.value))}
            />
          </label>
          <div className={styles.actions}>
            {[-5, -1, 1, 5].map((n) => (
              <button key={n} className={styles.action} type="button" onClick={() => adjust(live.delay + n)}>
                {n > 0 ? "+" : ""}
                {n} s
              </button>
            ))}
            <button className={styles.action} type="button" onClick={() => adjust(null)}>
              Auto
            </button>
            <button className={styles.action} type="button" onClick={() => adjust(0)}>
              Sync to Live
            </button>
          </div>
          {live.fault && <p role="alert">{live.fault}</p>}
          <button
            className={styles.action}
            type="button"
            onClick={() => {
              live.dispose();
              onOpen(circuit, "demo", 2026);
            }}
          >
            Disconnect live timing
          </button>
        </>
      ) : (
        <>
          <p>
            Live timing requires a separate{" "}
            <a href="https://openf1.org/auth.html" target="_blank" rel="noopener noreferrer">
              <u>OpenF1 subscription and access token</u>
            </a>
            . Stint keeps your token in memory for this session.
          </p>
          <div className={styles.actions}>
            <input
              ref={token}
              type="password"
              autoComplete="off"
              spellCheck="false"
              aria-label="OpenF1 access token"
              placeholder="OpenF1 access token"
              maxLength={4096}
              onChange={(e) => setEnabled(!!e.target.value.trim())}
            />
            <button
              type="button"
              className={styles.action}
              disabled={!enabled}
              onClick={() => {
                const access = token.current!.value.trim();
                token.current!.value = "";
                setEnabled(false);
                if (!window.isSecureContext) return setError("Use HTTPS to connect to live timing.");
                try {
                  setError("");
                  authorizeLive(circuit.id, access, () => onOpen(circuit, "live", currentYear));
                } catch {
                  setError("Unable to start the live timing worker.");
                }
              }}
            >
              Connect live timing
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
        </>
      )}
      <h3>Historical replay · {circuit.title}</h3>
      <label>
        Season{" "}
        <select value={year} onChange={(e) => setYear(+e.target.value)}>
          {Array.from({ length: latestYear - 2022 }, (_, i) => (
            <option key={i}>{2023 + i}</option>
          ))}
        </select>
      </label>
      <HistoricalDownload circuit={circuit} year={year} onOpen={onOpen} />
    </div>
  );
}
