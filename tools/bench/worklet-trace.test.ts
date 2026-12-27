import { expect, test } from "bun:test";
import type { Report } from "@stint/scene/bench/probe";
import { WorkletTrace } from "./worklet-trace";

const processor = "AudioWorkletProcessor::Process";
const author = processor+" (author script execution)";
const markers = [
  {name:"stint-audio-record-start",pid:4,ts:10000},
  {name:"stint-audio-record-end",pid:4,ts:1010000},
];
const samples = Array.from({length:375},(_,n) => ({
  name:author,ph:"X",pid:4,tid:8,ts:10000+Math.round(n*1e6/375),dur:n===2 ? 3100 : 600,
}));
const report = () => ({durationSeconds:1,audio:{quanta:375,maxUs:null,p95Us:null,underruns:0}} as unknown as Report);

test("native author durations use measured spans inside the marked window, even with reordered batches", () => {
  const trace = new WorkletTrace();
  trace.collect(samples.map(span => ({...span,name:processor,dur:4000})));
  trace.collect(samples);
  trace.collect([{...samples[0],pid:7,dur:9000},{...samples[0],ts:300,dur:9000},{...samples[0],ts:1010000,dur:9000}]);
  trace.collect(markers);
  const result = report();
  trace.apply(result);
  expect(result.audio).toMatchObject({quanta:375,maxUs:3100,p95Us:600,underruns:1,trace:{event:author,quanta:375}});
});

test("trace loss, missing coverage, conflicting worklets and callback spacing cannot pass as render duration", () => {
  for (const batch of [samples.slice(0,3),samples.map(s => ({...s,dur:undefined})),[...samples,{...samples[0],tid:9}]]) {
    const trace = new WorkletTrace();
    trace.collect(markers);
    trace.collect(batch);
    const result = report();
    trace.apply(result);
    expect(result.audio.maxUs).toBeNull();
  }
  const trace = new WorkletTrace();
  trace.collect(markers);
  trace.collect(samples);
  trace.lost = true;
  const result = report();
  trace.apply(result);
  expect(result.audio.maxUs).toBeNull();
});
