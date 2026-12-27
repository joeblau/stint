import { test, expect } from "./fixture";
import { packInput, packetSize, S } from "../../lib/audio/input";

// Test the compiled entrypoints on a fresh origin without starting a GPU scene
// or making sound on the host. This also catches incorrect Worker MIME headers.
for (const isolated of [false,true]) {
  test("engine worklet renders then releases through "+(isolated ? "shared snapshots" : "transferred packets"), async ({page}) => {
    await page.route("**/stint/audio-probe", route => route.fulfill({
      contentType:"text/html",body:"<!doctype html><title>Audio test</title>",
      headers: isolated ? {"Cross-Origin-Opener-Policy":"same-origin","Cross-Origin-Embedder-Policy":"require-corp"} : {},
    }));
    await page.goto("/stint/audio-probe");
    await page.locator("html").click();
    const word = packInput({rpm:12000,gear:6,inPit:false,drs:false,brake:0,throttle:1,speedKPH:252},1,1);
    const output = await page.evaluate(async ({isolated,packetSize,word,S}) => {
      if (isolated && (!crossOriginIsolated || typeof SharedArrayBuffer === "undefined")) return null;
      // Firefox lacks OfflineAudioContext.suspend. Its offline renderer
      // also defers MessagePort delivery, so monitor a muted real-time graph.
      const realtime = !isolated && !("suspend" in OfflineAudioContext.prototype);
      const ctx = realtime ? new AudioContext({sampleRate:48000}) : new OfflineAudioContext(2,48000,48000);
      if (ctx instanceof AudioContext) await ctx.resume();
      await ctx.audioWorklet.addModule("/stint/data/audio/stint-engine.js");
      await ctx.audioWorklet.addModule("/stint/data/audio/stint-score.js");
      const buffer = isolated ? new SharedArrayBuffer(8 + 3*packetSize) : undefined;
      const node = new AudioWorkletNode(ctx,"stint-engine",{
        numberOfInputs:0,outputChannelCount:[2],processorOptions:{buffer,bank:{}},
      });
      let failed = false;
      node.onprocessorerror = () => {failed = true;};

      const packet = buffer || new ArrayBuffer(packetSize);
      const offset = buffer ? 8 + packetSize : 0;
      new BigUint64Array(packet,offset,1)[0] = BigInt(word);
      const scene = new Float32Array(packet,offset+8,S.length);
      scene[S.active] = 1; scene[S.wind] = .6; scene[S.speed] = .85;
      if (ctx instanceof AudioContext) {
        const silent = ctx.createGain(), meter = ctx.createAnalyser();
        silent.gain.value = 0;
        meter.fftSize = 16384;
        node.connect(meter).connect(silent).connect(ctx.destination);
        const samples = new Float32Array(meter.fftSize);
        const sent = new Promise<void>(resolve => {
          node.port.onmessage = ({data}) => { if (data instanceof ArrayBuffer) resolve(); };
        });
        node.port.postMessage(packet,[packet as ArrayBuffer]);
        await sent;
        let engine = false, bounded = true;
        const start = ctx.currentTime;
        while (ctx.currentTime-start < 1) {
          await new Promise(resolve => setTimeout(resolve,25));
          meter.getFloatTimeDomainData(samples);
          engine ||= samples.some(x => Math.abs(x)>.03);
          bounded &&= samples.every(x => Math.abs(x)<.956);
        }
        await ctx.close();
        return [{failed,bounded,engine,silent:samples.every(x => x === 0)}];
      }
      node.connect(ctx.destination);
      // Offline contexts can finish all 375 quanta before their first
      // MessagePort task. Hold at the first block until the packet returns.
      const sent = buffer ? null : new Promise<void>(resolve => {
        node.port.onmessage = ({data}) => { if (data instanceof ArrayBuffer) resolve(); };
      });
      if (buffer) Atomics.store(new Int32Array(buffer),0,5);
      else node.port.postMessage(packet,[packet as ArrayBuffer]);
      const paused = sent && ctx.suspend?.(.01);
      const output = ctx.startRendering();
      if (paused) {
        await Promise.all([paused,sent]);
        await ctx.resume();
      }
      const rendered = await output;
      return [0,1].map(i => {
        const samples = rendered.getChannelData(i);
        return {
          failed,
          bounded:samples.every(x => Math.abs(x)<.956),
          engine:samples.slice(0,20000).some(x => Math.abs(x)>.03),
          silent:samples.slice(-4000).every(x => x===0),
        };
      });
    },{isolated,packetSize,word:word.toString(),S});
    test.skip(output === null,"SharedArrayBuffer unavailable.");
    for (const channel of output!) expect(channel).toEqual({failed:false,bounded:true,engine:true,silent:true});
  });
}
