"use client";

import { useSyncExternalStore } from "react";
import { Download, X } from "lucide-react";
import type { Circuit } from "@stint/replay-core/types";
import {
  beginExternalJob,
  replayKey,
  saveHistorical,
  useActiveDownload,
  useMissingData,
  useSavedReplays,
  type ExternalJob,
} from "@/lib/offline";
import styles from "./Sync.module.css";

interface Job {
  id: string;
  year: number;
  stage: string;
  progress: number;
  controller: AbortController;
}
let active: Job | null = null;
let failure: { key: string; message: string } | null = null;
const listeners = new Set<() => void>();
function publish() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const useOpenF1Download = () =>
  useSyncExternalStore(
    subscribe,
    () => active,
    () => null,
  );

async function start(circuit: Circuit, year: number) {
  if (active) return;
  const key = replayKey(circuit.id, year);
  const controller = new AbortController(),
    { signal } = controller;
  let externalJob: ExternalJob;
  try {
    externalJob = beginExternalJob(key, controller);
  } catch (error) {
    failure = {
      key,
      message: error instanceof Error ? error.message : "Download failed.",
    };
    publish();
    return;
  }
  const cancel = () => controller.abort();
  window.addEventListener("pagehide", cancel);
  window.addEventListener("stint:storage-cleared", cancel);
  active = { id: circuit.id, year, stage: "Finding race…", progress: 0, controller };
  failure = null;
  publish();
  const update = (progress: number, stage: string) => {
    if (active?.controller === controller && !signal.aborted) {
      active = { ...active, stage, progress: Math.max(active.progress, progress) };
      publish();
    }
  };
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL("../../lib/sync/download.worker.ts", import.meta.url), { type: "module" });
    const result = await new Promise<Parameters<typeof saveHistorical>[0]>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      worker!.onerror = () => reject(Error("Unable to start the OpenF1 download worker."));
      worker!.onmessage = ({ data }) => {
        if (signal.aborted || active?.controller !== controller) return;
        if (data.error) reject(Error(data.error));
        else if (data.result) resolve(data.result);
        else update(data.progress, data.stage);
      };
      worker!.postMessage({ circuit, year });
    });
    worker.terminate();
    worker = undefined;
    signal.throwIfAborted();
    const saved = result.saved as { circuitID?: string; year?: number };
    if (saved?.circuitID !== circuit.id || saved.year !== year)
      throw Error("The downloaded replay does not match the selected circuit and season.");
    update(0.94, "Rectifying replay data…");
    await saveHistorical(result, {
      signal,
      expectedEpoch: externalJob.epoch,
      externalJob,
      onProgress: ({ stage = "Saving replay", bytes, total }) => {
        const progress = /saving/i.test(stage)
          ? 0.97 + 0.01 * (total ? bytes / total : 0)
          : /optimi|pack|motion|encoding/i.test(stage)
            ? 0.96
            : 0.94;
        update(progress, stage);
      },
    });
  } catch (error) {
    if (!signal.aborted)
      failure = {
        key,
        message: error instanceof Error ? error.message : "Download failed.",
      };
  } finally {
    window.removeEventListener("pagehide", cancel);
    window.removeEventListener("stint:storage-cleared", cancel);
    worker?.terminate();
    externalJob.release();
    if (active?.controller === controller) active = null;
    publish();
  }
}

export function HistoricalWarning({ id }: { id: string }) {
  const missing = useMissingData(id);
  if (!missing?.length) return null;
  return (
    <p className={styles.warning} role="status" aria-live="polite">
      Replay saved without {missing.join(", ")}.
    </p>
  );
}

type Props = {
  circuit: Circuit;
  year?: number;
  compact?: boolean;
  onOpen?: (circuit: Circuit, source: "historical", year: number) => void;
};
export function HistoricalDownload({ circuit, year = 2026, compact, onOpen }: Props) {
  const job = useOpenF1Download(),
    busy = useActiveDownload(),
    key = replayKey(circuit.id, year);
  const error = useSyncExternalStore(
    subscribe,
    () => (failure?.key === key ? failure.message : null),
    () => null,
  );
  const saved = useSavedReplays()[key] === "historical";
  const mine = job?.id === circuit.id && job.year === year;
  const label = mine ? "Cancel download" : saved ? "Open race" : "Download from OpenF1";
  const testid = compact
    ? (mine ? "cancel-download-" : "download-race-") + circuit.id
    : mine
      ? "cancel-race-pack"
      : "download-race-pack";
  const button = (
    <button
      type="button"
      data-testid={testid}
      className={compact ? styles.icon : styles.action}
      disabled={!mine && (saved ? !onOpen : !!busy || !!job)}
      title={error ?? label}
      aria-label={label + " · " + circuit.title}
      onClick={(event) => {
        event.stopPropagation();
        if (mine) job.controller.abort();
        else if (saved) onOpen?.(circuit, "historical", year);
        else void start(circuit, year);
      }}
    >
      {mine ? <X size={16} /> : <Download size={16} />} {!compact && label}
    </button>
  );
  if (compact) return button;
  return (
    <div className={styles.stack}>
      {button}
      {mine && (
        <div role="status" aria-live="polite">
          {job.stage}
          <progress value={job.progress} max="1" aria-label="Download progress" />
        </div>
      )}
      {saved && <HistoricalWarning id={key} />}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
