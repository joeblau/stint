import type { Replay } from "@stint/replay-core/types";
import { Check } from "lucide-react";
import type { LiveReplay } from "@/lib/sync/live";
import styles from "./Sync.module.css";

export function Provenance({ replay, time, liveOnly }: { replay: Replay; time: number; liveOnly?: boolean }) {
  if (replay.source !== "live") {
    if (liveOnly) return null;
    return (
      <span className={styles.badge}>
        {replay.source === "historical" ? (
          <>
            {replay.manifest?.verified === true && <Check size={14} color="#69c98f" aria-label="Verified" role="img" />}
            HISTORICAL
          </>
        ) : replay.source === "demo" ? (
          "SIMULATED"
        ) : (
          "PREVIEW"
        )}
      </span>
    );
  }
  const live = replay as LiveReplay;
  const label = live.stalled ? "Reconnecting…" : live.manual == null ? "LIVE" : "TV SYNC";
  return (
    <span className={styles.badge}>
      <span className={styles.dot} />
      <span role="status" aria-live="polite">
        {label}
      </span>
      <span>· −{Math.max(0, live.duration - time).toFixed(1)}s</span>
    </span>
  );
}
