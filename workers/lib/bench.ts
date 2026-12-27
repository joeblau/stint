"use client";

import { useEffect, useRef } from "react";
import type { useSession } from "./useSession";
import type { RaceAudio } from "./engine";
import type { Preferences } from "./viewer";
import type { HeapSample } from "@stint/scene/bench/probe";
import type { Harness } from "./benchmark";

export type Controls = Pick<ReturnType<typeof useSession>, "session" | "navigate" | "patch" | "onCamera"> & {
  audio: RaceAudio;
  changePrefs(patch: Partial<Preferences>): void;
  prefs: Preferences;
};

declare global {
  interface Window {
    __stintBench?: Harness;
    __stintCollectHeap?: () => Promise<HeapSample>;
    __stintColdComplete?: () => Promise<{ bytes: number; deferred: number }>;
  }
}

/** No probes, frame loops or benchmark dependencies on normal page loads. */
export function useBenchmark(controls: Controls) {
  const current = useRef(controls);
  current.current = controls;
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("bench") !== "1" && !("__stintBench" in window)) return;
    const abort = new AbortController();
    performance.setResourceTimingBufferSize(4000);
    void import("./benchmark").then(({ install }) => {
      if (!abort.signal.aborted) install(() => current.current, params, abort.signal);
    });
    return () => abort.abort();
  }, []);
}
