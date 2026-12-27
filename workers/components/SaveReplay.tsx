"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Download, RotateCw, Square, Trash2 } from "lucide-react";
import type { Circuit } from "@stint/replay-core/types";
import { useDownload } from "@/lib/offline";
import styles from "./SaveReplay.module.css";

export function SaveReplay({ circuit, compact = false, disabled, sidebar, source }: { circuit: Circuit; source?: "historical" | "preview"; compact?: boolean; disabled?: boolean; sidebar?: boolean }) {
  const { status, progress, error, bytes, total, save, cancel, remove } = useDownload(circuit, source);
  const [confirm, setConfirm] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.close();
    setConfirm(false);
  }, [circuit.id, status]);
  useEffect(() => {
    if (!confirm) return;
    const timer = setTimeout(() => setConfirm(false), 4000);
    return () => clearTimeout(timer);
  }, [confirm]);
  const active = status === "starting" || status === "downloading";
  const saved = status === "saved";
  const retry = status === "error" || status === "partial";
  const action = active ? "Cancel download" : saved ? confirm ? "Confirm removal" : "Remove offline copy" :
    retry ? "Resume download" : "Save offline";
  const pct = Math.round(Math.max(0, Math.min(1, progress || 0)) * 100);
  const amount = total ? (saved ? "" : Math.floor(bytes / 1048576) + " of ") + Math.ceil(total / 1048576) + " MB" : "";
  const title = [circuit.title, action, amount, error].filter(Boolean).join(" · ");
  const Icon = saved ? (confirm ? Trash2 : Check) : retry ? RotateCw : Download;
  const button = (
    <button type="button" disabled={disabled} className={styles.save}
      data-testid={sidebar ? (active ? "cancel-download-" : "download-race-") + circuit.id :
        saved ? "delete-race-pack" : active ? "cancel-race-pack" : "download-race-pack"} data-saved={saved} data-compact={compact}
      data-warn={!!error || confirm} aria-label={title} title={title}
      onClick={event => {
        event.stopPropagation();
        if (compact && (retry || saved)) dialog.current?.showModal();
        else if (active) cancel();
        else if (!saved) save();
        else if (confirm) remove();
        else setConfirm(true);
      }}>
      {active ? <span className={styles.progress}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
          <circle cx="12" cy="12" r="10" stroke="currentColor" opacity=".23" strokeWidth="2" fill="none" />
          <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" pathLength="100"
            strokeDasharray={`${pct} 100`} transform="rotate(-90 12 12)" fill="none" />
        </svg>
        <Square size={6} fill="currentColor" strokeWidth={0} />
      </span> : <Icon size={compact ? 15 : 16} strokeWidth={1.85} />}
      {!compact && <span aria-live="polite">{active ? (total ? `Saving · ${pct}%` : "Preparing…") :
        saved && !confirm ? "Saved offline" : error ? "Retry download" : !saved && !retry ? "Download Race Pack" : action}</span>}
    </button>
  );
  if (compact) return <>{button}
    {(retry || saved) && <dialog ref={dialog} className={styles.dialog} aria-label={circuit.title + " download"}>
      <h3>{circuit.title}</h3>
      {amount && <p>{amount}{saved ? " saved" : " downloaded"}</p>}
      {error && <p className={styles.error}>{error}</p>}
      {retry && <button onClick={save}>Resume download</button>}
      <button className={styles.error} onClick={remove}>{saved ? "Remove offline copy" : "Discard download"}</button>
      <button onClick={() => dialog.current?.close()}>Cancel</button>
    </dialog>}
  </>;
  return <div>
    <div className={styles.row}>
      {button}
      {retry && total > 0 && <button aria-label={confirm ? "Confirm removal" : "Discard download"}
        title={confirm ? "Confirm removal" : "Discard download"} className={styles.discard}
        onClick={() => confirm ? remove() : setConfirm(true)}>
        {confirm ? "Discard?" : <Trash2 size={14} />}
      </button>}
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </div>;
}
