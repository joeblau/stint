"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, LockKeyhole } from "lucide-react";
import type { Circuit } from "@stint/replay-core/types";
import { circuits } from "@stint/replay-core/catalog";
import { replayIdentity } from "@stint/replay-core/history/wire";
import {
  clearOfflineStorage, importReplay, inspectImport, run, useActiveDownload, useSavedReplays, type ReplayImport,
} from "@/lib/offline";
import { library, type Entry } from "@/lib/offline/storage";
import { cacheSize, clearCache } from "@/lib/offline/db";
import type { Progress } from "@/lib/offline/stintpack";
import styles from "./StorageDashboard.module.css";

function size(bytes = 0) {
  return (bytes / 1_048_576).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " MiB";
}

export interface StorageSnapshot {
  entries: Entry[];
  usage: StorageEstimate;
  persistent: boolean;
  bytes: number;
  installed: boolean;
}

export async function runGuardedRefresh(options: {
  generationRef: { current: number };
  mountedRef: { current: boolean };
  load: () => Promise<StorageSnapshot>;
  commit: (snapshot: StorageSnapshot) => void;
}): Promise<boolean> {
  const generation = ++options.generationRef.current;
  try {
    const snapshot = await options.load();
    if (!options.mountedRef.current || generation !== options.generationRef.current) return false;
    options.commit(snapshot);
    return true;
  } catch (reason) {
    if (!options.mountedRef.current || generation !== options.generationRef.current) return false;
    throw reason;
  }
}

async function droppedFolder(entry: FileSystemEntry, signal: AbortSignal) {
  if (!entry.isDirectory) throw new Error("Drop a single replay folder.");
  const files: File[] = [];
  async function collect(dir: FileSystemDirectoryEntry, root: string) {
    const reader = dir.createReader();
    for (;;) {
      signal.throwIfAborted();
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) {
        signal.throwIfAborted();
        const path = root + "/" + child.name;
        if (child.isDirectory) {
          const rootChild = !root.includes("/");
          const race = rootChild && circuits.some(c => c.id === child.name.replace(/^\d{4}-/, ""));
          const asset = ["audio", "chunks"].includes(child.name) && (rootChild || root.split("/").length === 2);
          if (race || asset) {
            await collect(child as FileSystemDirectoryEntry, path);
          }
        } else {
          const file = await new Promise<File>((resolve, reject) => (child as FileSystemFileEntry).file(resolve, reject));
          Object.defineProperty(file, "webkitRelativePath", { value: path });
          files.push(file);
        }
      }
    }
  }
  await collect(entry as FileSystemDirectoryEntry, entry.name);
  return files;
}

export default function StorageDashboard({ onOpen }: { onOpen: (circuit: Circuit, year: number, source: "historical" | "preview") => void }) {
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const abort = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const refreshGenerationRef = useRef(0);
  const [selection, setSelection] = useState<ReplayImport>();
  const [preview, setPreview] = useState(false);
  const [strictMotion, setStrictMotion] = useState(false);
  const [progress, setProgress] = useState<Progress>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [usage, setUsage] = useState<StorageEstimate>({});
  const [persistent, setPersistent] = useState(false);
  const [bytes, setBytes] = useState(0);
  const [confirm, setConfirm] = useState("");
  const [installed, setInstalled] = useState(false);
  const active = useActiveDownload();
  const saved = useSavedReplays();
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshGenerationRef.current += 1;
    };
  }, []);
  const report = useCallback((reason: unknown) => {
    if (!mountedRef.current) return;
    if (reason instanceof Error && reason.name === "AbortError") return;
    setError(reason instanceof Error ? reason.message : "Storage unavailable.");
  }, []);
  const refresh = useCallback(async () => {
    await runGuardedRefresh({
      generationRef: refreshGenerationRef,
      mountedRef,
      load: async () => {
        const [packs, estimate, persisted, http] = await Promise.all([
          library(), navigator.storage?.estimate?.(), navigator.storage?.persisted?.(), cacheSize(),
        ]);
        return {
          entries: packs,
          usage: estimate ?? {},
          persistent: !!persisted,
          bytes: http,
          installed: !!navigator.serviceWorker?.controller,
        };
      },
      commit: (snapshot) => {
        setEntries(snapshot.entries);
        setUsage(snapshot.usage);
        setPersistent(snapshot.persistent);
        setBytes(snapshot.bytes);
        setInstalled(snapshot.installed);
      },
    });
  }, []);
  useEffect(() => { void refresh().catch(report); }, [saved, refresh, report]);
  const inspect = useCallback(async (files: FileList | FileSystemEntry) => {
    if (abort.current) return;
    const job = abort.current = new AbortController();
    setError("");
    setNotice("");
    setSelection(undefined);
    setPreview(false);
    setStrictMotion(false);
    setProgress({ stage: "Reading folder", bytes: 0, total: 0 });
    try {
      const picked = "isDirectory" in files ? await droppedFolder(files, job.signal) : files;
      const selection = await inspectImport(picked, job.signal);
      if (!job.signal.aborted && mountedRef.current) setSelection(selection);
    } catch (error) { if (!job.signal.aborted) report(error); }
    finally {
      abort.current = null;
      if (mountedRef.current) setProgress(undefined);
    }
  }, [report]);
  useEffect(() => {
    const parent = root.current?.closest("dialog");
    function drop(e: DragEvent) {
      e.preventDefault();
      const items = e.dataTransfer?.items;
      const entry = items?.length === 1 && items[0].webkitGetAsEntry?.();
      if (entry && !abort.current) void inspect(entry);
      else setError("Choose one replay folder using the folder picker.");
    }
    function over(e: DragEvent) { e.preventDefault(); }
    function changed() { if (mountedRef.current) setInstalled(!!navigator.serviceWorker?.controller); }
    navigator.serviceWorker?.addEventListener("controllerchange", changed);
    parent?.addEventListener("dragover", over);
    parent?.addEventListener("drop", drop);
    return () => {
      abort.current?.abort();
      parent?.removeEventListener("dragover", over);
      parent?.removeEventListener("drop", drop);
      navigator.serviceWorker?.removeEventListener("controllerchange", changed);
    };
  }, [inspect]);
  const install = async () => {
    if (!selection || abort.current) return;
    const job = abort.current = new AbortController();
    setProgress({ stage: "Checking replay", bytes: 0, total: 0 });
    try {
      await importReplay(selection, {
        signal: job.signal,
        onProgress: (next) => { if (mountedRef.current) setProgress(next); },
        preview,
        strictMotion,
      });
      if (!mountedRef.current) return;
      setNotice(selection.title + " saved offline.");
      await refresh();
    } catch (error) { report(error); }
    finally {
      abort.current = null;
      if (mountedRef.current) {
        setProgress(undefined);
        setSelection(undefined);
      }
    }
  };
  async function remove() {
    dialog.current?.close();
    setError("");
    if (confirm === "*") await clearOfflineStorage();
    else await run(confirm, true, true);
    if (!mountedRef.current) return;
    setNotice(confirm === "*" ? "Offline data cleared." : "Offline copy removed.");
    await refresh();
  }
  const removePrompt = (id: string) => { setConfirm(id); dialog.current?.showModal(); };
  const used = usage.usage ?? 0, quota = usage.quota ?? 0;
  const label = size(used) + " of " + size(quota) + " used";
  return <section ref={root} className={styles.root} aria-label="Offline and storage">
    <h3>Offline &amp; Storage</h3>
    <strong className={styles.badge} data-on={installed}>{installed ? "Offline player ready" : "Online player"}</strong>
    <p>Saved packs include circuit surveys, maps, 3D venues, cars, race audio, the calendar soundtrack and globe imagery.
      Credits and custom music stay on this device. Live timing, new downloads and uncached satellite imagery require internet access.</p>
    {quota > 0 && <>
      <progress max={quota} value={used} role="progressbar" aria-label="Device storage" aria-valuemin={0}
        aria-valuenow={used} aria-valuemax={quota} aria-valuetext={label} />
      <p>{label}</p>
    </>}
    <div className={styles.row}>
      <span>{persistent ? "Persistent storage enabled" : "Browser may reclaim space"}</span>
      {!persistent && <button onClick={async () => {
        try {
          const granted = await navigator.storage?.persist?.();
          if (!mountedRef.current) return;
          setPersistent(!!granted);
          if (!granted) setNotice("This browser did not grant persistent storage.");
        } catch (e) { report(e); }
      }}>Keep downloads</button>}
    </div>
    <div className={styles.row}>
      <span>OpenF1 · {size(bytes)}</span>
      <button onClick={() => void clearCache().then(refresh).catch(report)}>Clear OpenF1 cache</button>
    </div>
    <h3>Local replays</h3>
    <p>Choose a converted folder or a Mac .stintpack, or drop one here. Your files stay on this device.</p>
    <input hidden type="file" multiple {...{ webkitdirectory: "" }} ref={input} aria-label="Replay folder"
      onChange={e => { if (e.target.files?.length) void inspect(e.target.files); e.target.value = ""; }} />
    <button disabled={!!progress} onClick={() => input.current?.click()}><FolderOpen size={15} /> Choose replay folder</button>
    {selection && !progress && <div className={styles.preview}>
      <strong>{selection.circuit.title} · {selection.year}</strong>
      <p>{selection.title}</p>
      <p>{selection.native ? ".stintpack" : selection.source} · {selection.revision.slice(0, 10)} · {size(selection.bytes)} · {selection.files} files</p>
      {selection.native && <>
        <label className={styles.option}><input type="checkbox" checked={preview}
          onChange={e => setPreview(e.target.checked)} /> Save as opening laps</label>
        <p>Choose this for packs from the Mac OpeningLaps folder to keep the full race separate.</p>
        {selection.hasMotionLock && <label className={styles.option}><input type="checkbox" checked={strictMotion}
          onChange={e => setStrictMotion(e.target.checked)} /> Also verify the original motion.bin checksum</label>}
      </>}
      {(preview ? selection.replacesPreview : selection.replaces) && <p>Replaces existing offline copy</p>}
      <div className={styles.actions}>
        <button onClick={install}>Import replay</button>
        <button onClick={() => setSelection(undefined)}>Cancel</button>
      </div>
    </div>}
    <div role="status" aria-live="polite">{progress ? <>
      <p>{progress.stage} {progress.total > 0 && Math.round(100 * progress.bytes / progress.total) + "%"}
        {progress.stage === "Saving replay" && progress.total > 0 && " · " + size(progress.bytes) + " of " + size(progress.total)}</p>
      <progress aria-label="Import progress" aria-valuetext={progress.total ? undefined : progress.stage}
        max={progress.total || 1} value={progress.bytes} />
      <button onClick={() => abort.current?.abort()}>Cancel</button>
    </> : notice}</div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <h3>Saved circuits</h3>
    {!entries.length && <p>No saved circuits on this device.</p>}
    {entries.map(({ id, state, totalBytes, exclusiveBytes }) => {
      const identity = replayIdentity(id.replace(/^preview-/, ""));
      const circuit = circuits.find(c => c.id === identity.id);
      const ready = state.status === "saved";
      return <article className={styles.pack} key={id}>
        <strong>{circuit?.title ?? id} · {identity.year}</strong>
        <p>{ready && state.verifiedAt && <LockKeyhole size={12} aria-label="Verified" />} {state.imported && "Imported · "}
          {state.source === "historical" ? "Historical" : "Preview"} · {state.revision?.slice(0, 10)}</p>
        <p>{size(totalBytes)} total · {size(exclusiveBytes)} exclusive</p>
        {state.error && <p role="alert">{state.error}</p>}
        <div className={styles.actions}>
          {ready && circuit ? <button onClick={() => onOpen(circuit, identity.year, state.source ?? "historical")}>Open race</button> :
            <button disabled={!!active} onClick={() => state.imported ? input.current?.click() :
              void run(id, false, true).then(refresh).catch(report)}>Repair</button>}
          <button disabled={active === id.replace(/^preview-/, "")} onClick={() => removePrompt(id)}>Remove</button>
        </div>
      </article>;
    })}
    <button className={styles.error} disabled={!!active} onClick={() => removePrompt("*")}>Clear all offline storage</button>
    <dialog ref={dialog} className={styles.confirm} onCancel={e => e.stopPropagation()} aria-label="Confirm removal">
      <strong>{confirm === "*" ? "Clear all offline storage?" : "Remove offline copy?"}</strong>
      <p>{confirm === "*" ? "Removes saved races, local imports, custom music and caches. Keeps the app installed." :
        "You will need to download the race or import the original folder again."}</p>
      <div className={styles.actions}>
        <button onClick={() => dialog.current?.close()}>Cancel</button>
        <button className={styles.error} onClick={() => void remove().catch(report)}>Confirm removal</button>
      </div>
    </dialog>
  </section>;
}
