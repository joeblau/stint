"use client";

import { CirclePlay, ShieldCheck } from "lucide-react";
import type { Circuit } from "@stint/replay-core/types";
import { circuits } from "@stint/replay-core/catalog";
import { useActiveDownload, useDownload } from "@/lib/offline";
import { HistoricalDownload, useOpenF1Download } from "../sync/HistoricalDownload";
import { SaveReplay } from "../SaveReplay";
import type { CalendarProps } from "../CalendarView";
import { racePackEligibility } from "./dates";
import styles from "../CalendarView.module.css";

interface Props extends Pick<CalendarProps, "available" | "onOpen"> {
  circuit: Circuit;
  now: number | null;
  compact?: boolean;
  sidebar?: boolean;
}

export function Pack({ circuit, now, available, onOpen, compact, sidebar }: Props) {
  const active = useActiveDownload();
  const openF1 = useOpenF1Download();
  const state = useDownload(circuit, available[circuit.id]);
  const busy = (!!active && active !== circuit.id) || !!openF1;
  const saved = state.status === "saved";
  if (sidebar && saved) return <button className={styles.playSaved} aria-label={`Play saved replay · ${circuit.title}`}
    type="button" onClick={() => onOpen(circuit, state.source ?? available[circuit.id])}><CirclePlay size={18} /></button>;
  if (!saved && !racePackEligibility(circuit, now, available)) {
    return compact ? null : <span className={styles.packLabel}>Simulated replay</span>;
  }
  if (!saved && !available[circuit.id]) return <HistoricalDownload circuit={circuit} compact={compact} onOpen={onOpen} />;
  const downloading = state.status === "downloading" || state.status === "starting";
  const button = <SaveReplay circuit={circuit} source={available[circuit.id]} compact={compact} disabled={!saved && !downloading && busy} sidebar={sidebar} />;
  if (compact) return button;
  return <div className={styles.pack}>
    {saved && (state.verifiedAt && state.streams?.length ?
      <span><ShieldCheck size={14} />Race Pack locked · {state.streams.length} streams</span> :
      <span>Saved on this device · OpenF1</span>)}
    {downloading && <progress max={1} value={state.progress} aria-label="Saving race pack" />}
    {button}
    {!saved && !downloading && state.status === "idle" && <span>Weather · Radio · Flags</span>}
  </div>;
}

function Progress({ circuit }: { circuit: Circuit }) {
  const state = useDownload(circuit);
  return <footer className={styles.progress} role="status">
    {circuit.title} · Saving {Math.floor(state.progress * 100)}%
    <progress max={1} value={state.progress} />
  </footer>;
}

export function DownloadProgress() {
  const active = useActiveDownload();
  const openF1 = useOpenF1Download();
  const circuit = circuits.find(c => c.id === active);
  if (openF1) return <footer className={styles.progress} role="status">
    {openF1.stage}<progress max={1} value={openF1.progress} />
  </footer>;
  if (circuit) return <Progress circuit={circuit} />;
  return <footer className={styles.progress}>Race weekends · local dates</footer>;
}
