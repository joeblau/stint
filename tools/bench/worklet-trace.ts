import type { CDPSession, Page } from "@playwright/test";
import { percentile, type Report } from "@stint/scene/bench/probe";

const author = "AudioWorkletProcessor::Process (author script execution)";
const processor = "AudioWorkletProcessor::Process";
const begin = "stint-audio-record-start", end = "stint-audio-record-end";

type TraceEvent = { name?: string; ph?: string; ts?: number; dur?: number; pid?: number; tid?: number };
type Span = { start: number; us: number; pid: number; tid: number };

/** Chrome's complete events use microseconds on the same monotonic clock as
 * the user timing marks. Only collect processor spans, never callback spacing. */
export class WorkletTrace {
  private start?: number;
  private stop?: number;
  private pid?: number;
  private spans: { [key: string]: Span[] } = { [author]:[], [processor]:[] };
  private stopPid?: number;
  lost = false;

  collect(events: TraceEvent[]) {
    for (const {name,ph,ts,dur,pid,tid} of events) {
      if (ts === undefined || !Number.isFinite(ts)) continue;
      if (name === begin) { this.start = ts; this.pid = pid; }
      if (name === end) { this.stop = ts; this.stopPid = pid; }
      if ((name !== author && name !== processor) || ph !== "X" || dur === undefined ||
          !Number.isFinite(dur) || dur < 0 || pid === undefined || tid === undefined) continue;
      // Perfetto batches per thread. The user marks can arrive after the audio events.
      this.spans[name].push({ start:ts, us:dur, pid, tid });
    }
  }

  apply(report: Report) {
    if (report.audio.maxUs != null) return;
    const { start, stop } = this;
    if (this.lost || start === undefined || stop === undefined || stop <= start || this.pid === undefined || this.pid !== this.stopPid) {
      console.warn("Incomplete or ambiguous Chrome audio trace. Worklet timing remains unavailable.");
      return;
    }
    // The runner requests 48 kHz and 128-frame render quanta. Leave the gate
    // unresolved on trace loss or partial coverage instead of extrapolating.
    for (const event of [author,processor]) {
      const window = this.spans[event].filter(span => span.pid === this.pid && span.start >= start && span.start < stop);
      if (new Set(window.map(span => span.tid)).size !== 1) continue;
      const values = window.map(span => span.us).sort((a,b) => a-b);
      if (values.length < 350 * report.durationSeconds || values.at(-1) === 0) continue;
      Object.assign(report.audio,{
        maxUs:values.at(-1)!, p95Us:percentile(values,.95),
        underruns:Math.max(report.audio.underruns, values.filter(us => us > 128e6/48000).length),
        trace:{source:"Chrome DevTools Protocol",event,quanta:values.length,windowUs:stop-start},
      });
      console.log("Worklet trace · "+event+" · "+values.length+" render quanta");
      return;
    }
    console.warn("Chrome did not provide sufficient worklet timings. The audio gate remains unresolved.");
  }
}

/** Only activate tracing when a warm-up message lacks a worklet clock.
 * Collect after memory and seek tests to avoid contention from CDP decoding. */
export async function installWorkletTrace(page: Page, cdp: CDPSession) {
  let started: Promise<boolean> | undefined;
  const trace = new WorkletTrace();
  await page.exposeFunction("__stintTraceWorklet", () => {
    started ??= cdp.send("Tracing.start", {
      transferMode:"ReportEvents",
      traceConfig:{
        excludedCategories:["*"],
        includedCategories:["blink.user_timing","disabled-by-default-audio-worklet","disabled-by-default-webaudio.audionode","webaudio"],
      },
    }).then(() => true).catch(error => {
      console.warn("Worklet tracing unavailable",error);
      return false;
    });
  });
  await page.addInitScript(({begin,end}) => {
    window.addEventListener("stint:audio",event => {
      if ((event as CustomEvent).detail.maxUs == null) {
        void (window as unknown as { __stintTraceWorklet(): Promise<void> }).__stintTraceWorklet();
      }
    },{once:true});
    const observer = new MutationObserver(() => {
      const button = document.querySelector("[data-stint-benchmark]");
      if (!button) return;
      observer.disconnect();
      const status = new MutationObserver(() => {
        if (button.textContent?.startsWith("Recording frame and audio timings")) performance.mark(begin);
        if (button.textContent?.startsWith("Measuring cached seeks")) {
          performance.mark(end);
          status.disconnect();
        }
      });
      status.observe(button,{childList:true,characterData:true,subtree:true});
    });
    observer.observe(document,{childList:true,subtree:true});
  },{begin,end});
  return async (report: Report) => {
    if (!started || !await started) return;
    cdp.on("Tracing.dataCollected",({value}) => trace.collect(value as unknown as TraceEvent[]));
    const done = new Promise<void>(resolve => cdp.once("Tracing.tracingComplete",event => {
      trace.lost = event.dataLossOccurred;
      resolve();
    }));
    await cdp.send("Tracing.end");
    await done;
    trace.apply(report);
  };
}
