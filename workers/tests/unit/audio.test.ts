import { describe, expect, test } from "bun:test";
import { parseExtras, activeRadioAt } from "@stint/replay-core/events";
import { sha256 } from "@stint/replay-core/hash";
import { type Bank, decodePCM, EngineInput, highWord, lowWord, packInput, S, SpatialSceneBox, unitFor, unread } from "../../lib/audio/input";
import { EngineSynthesizer, units } from "../../lib/audio/synth";
import { EngineProcessor } from "../../lib/audio/stint-engine";
import { Ambience, FilmMicrophone, limitScale, Reflections } from "../../lib/audio/ambience";
import { acousticSample, type Acoustics, doppler, driverHash, perspectives } from "../../lib/audio/scene";
import { readScore } from "../../lib/audio/score";
import { Sampler } from "../../lib/audio/stint-score";
import { AudioCoordinator, policy } from "../../lib/audio/coordinator";
import { defaults } from "../../lib/preferences";
import { duration, level, messages, RadioLibrary, teamInk } from "../../lib/audio/radio";

const resources = import.meta.dir+"/../../../apple/Stint/Resources/";
const bytes = (name: string) => Bun.file(resources+"Audio/"+name).arrayBuffer();
const telemetry = {rpm:12000,gear:7,inPit:false,drs:false,throttle:1,brake:0,speedKPH:200};
const bank: Bank = {};
for (const key of ["Montreal","Monza","Pursuit","Grandstand"] as const) bank[key] = decodePCM(await bytes(key+".wav"));

describe("Engine and worklet", () => {
  test("all control fields round-trip, clamp and never alias the unread sentinel", () => {
    const word = packInput({...telemetry,inPit:true,drs:true,brake:.25},4,255);
    expect(word).toEqual(0xff8040ff04372ee0n);
    const input = new EngineInput();
    input.read(word);
    expect({...input}).toEqual({rpm:12000,gear:7,inPit:true,drs:true,unitIndex:4,throttle:1,brake:64/255,roadSpeed:128/255,source:255});
    const max = packInput({...telemetry,rpm:1e9,gear:35,inPit:true,brake:2,speedKPH:410},255,511,true);
    expect(max).not.toBe(unread);
    input.read(max);
    expect([input.rpm,input.gear,input.inPit,input.brake,input.roadSpeed,input.source]).toEqual([65535,8,false,1,1,255]);
    expect(packInput({...telemetry,rpm:-2,gear:-99,speedKPH:-1,throttle:-1},0,256)).toBe(0n);
  });
  test("triple buffering takes the latest complete snapshot once", () => {
    const producer = new SpatialSceneBox(), consumer = new SpatialSceneBox(producer.buffer);
    for (let i=1;i<=120;i++) {
      producer.next.scene[2] = i;
      const input = packInput(telemetry,i%5,i);
      producer.publish(input);
      if (i%3) continue;
      const packet = consumer.read()!;
      expect(packet.scene[2]).toBe(i);
      const a = new EngineInput(), b = new EngineInput();
      a.read(input);
      b.readParts(Atomics.exchange(packet.words,lowWord,0xffffffff),Atomics.exchange(packet.words,highWord,0xffffffff));
      expect(b).toEqual(a);
      expect(Atomics.load(packet.word,0)).toBe(unread);
      expect(consumer.read()).toBeUndefined();
    }
  });
  test("five profiles match OpenF1 team names and 513-sample unit-RMS tables", () => {
    expect(["Alpine","Haas F1 Team","Visa Cash App Racing Bulls","Aston Martin","Audi","Cadillac","unknown"].map(unitFor))
      .toEqual([0,1,2,3,4,1,0]);
    for (const unit of units) for (const channel of unit.tables) {
      expect(channel[512]).toBe(channel[0]);
      expect(channel.slice(0,512).reduce((x,y)=>x+y*y,0)/512).toBeCloseTo(1,5);
    }
    expect(bank.Montreal![0].length).toBe(61921);
    expect(bank.Monza![1].length).toBe(82081);
    expect(() => decodePCM(new ArrayBuffer(12))).toThrow();
  });
  test("4.5 seconds across recorded loop seams, all suppliers", () => {
    const l = new Float32Array(216000), r = new Float32Array(l.length);
    for (let unit=0;unit<5;unit++) {
      const synth = new EngineSynthesizer(48000,bank);
      synth.set(packInput(telemetry,unit,1));
      synth.render(l,r,0,l.length);
      expect(l.every(x=>Math.abs(x)<.82) && r.every(x=>Math.abs(x)<.82)).toBe(true);
      const rms: number[] = [], hf: number[] = [];
      let low = 0;
      for (let i=16000; i+9600<=l.length; i+=9600) {
        let full = 0, high = 0;
        for (let j=i; j<i+9600; j++) {
          const x = l[j];
          low += .28*(x-low);
          full += x*x; high += (x-low)**2;
        }
        rms.push(full); hf.push(high);
      }
      const swing = (powers: number[]) => 10*Math.log10(Math.max(...powers)/Math.min(...powers));
      expect(swing(rms)).toBeLessThan(2.8);
      expect(swing(hf)).toBeLessThan(3);
    }
  },30000);
  test("shift direction, pit limiter, generation reset and pure synthesis", () => {
    const synth = new EngineSynthesizer();
    const left = new Float32Array(4800), right = new Float32Array(4800);
    const run = (gear: number, count: number, source = 0, inPit = false) => {
      synth.set(packInput({...telemetry,gear,inPit},0,source));
      synth.render(left,right,0,count);
    };
    run(6,4800);
    expect(left.some(x=>Math.abs(x)>.1)).toBe(true);
    expect(right.every(x=>Math.abs(x)<.82)).toBe(true);
    run(7,1); expect(synth.cut).toBeGreaterThan(.99); expect(synth.blip).toBe(0);
    run(5,1); expect(synth.cut).toBe(0); expect(synth.blip).toBeGreaterThan(.99); expect(synth.popEnv).toBeGreaterThan(.5);
    run(2,390,1); expect(synth.cut+synth.blip+synth.popEnv).toBe(0);
    expect(synth.pitPhase).toBe(0);
    run(2,1200,1,true); expect(synth.pitPhase).toBeCloseTo(21/40,2);
  });
  test("sample watchdog including release at 48 and 44.1 kHz", () => {
    for (const rate of [48000,44100]) {
      const engine = new EngineProcessor(rate,{});
      const l = new Float32Array(rate), r = new Float32Array(rate);
      engine.submit(packInput(telemetry,2,1),new Float32Array(S.length));
      engine.render(l,r);
      const stop = rate/2+Math.round(.008*rate);
      expect(l.slice(stop-30,stop).some(x=>x!==0)).toBe(true);
      expect(l.slice(stop).every(x=>x===0) && r.slice(stop).every(x=>x===0)).toBe(true);
    }
  });
});

describe("Spatial sound", () => {
  test("all venue profiles, crowd seam, portal and pit overrides", async () => {
    const data: Acoustics = await Bun.file(resources+"VenueAcoustics.json").json();
    expect(Object.keys(data)).toHaveLength(23);
    for (const [id,site] of Object.entries(data)) {
      expect(site.crowd.length).toBe(Math.ceil(site.stations/5));
      expect(acousticSample(data,id,site.stations,site.stations-1,1,false).crowd).toBeCloseTo(site.crowd[0]/255);
    }
    expect(data.monaco.covers).toEqual([[744,927]]);
    expect(data.madrid.covers).toEqual([[709,741],[1947,2011]]);
    expect(acousticSample(data,"monaco",data.monaco.stations,750,0,false).tunnel).toBe(.5);
    expect(acousticSample(data,"yasmarina",data.yasmarina.stations,33,0,true).tunnel).toBe(.85);
    expect(acousticSample(data,"monaco",1,750,0,false)).toEqual({crowd:.16,tunnel:0});
  });
  test("causal delay, snap across cuts, prefill, and no stale reflection tail", () => {
    const mic = new FilmMicrophone(48000), reflections = new Reflections(48000);
    for (let i=0; i<5000; i++) mic.mix(.1,.1,0);
    mic.position(34.3,0);
    expect(mic.delay).toBeCloseTo(4800);
    mic.mix(.1,.1,0);
    expect(mic.blend).toBeGreaterThan(0);
    mic.position(100,0);
    expect(mic.delay).toBeCloseTo(100*48000/343);
    mic.reset(); mic.position(34.3,0);
    for (let i=0; i<4799; i++) mic.mix(1,1,0);
    expect(mic.blend).toBe(0);
    reflections.mix(1,0,1,1,0);
    for (let i=0; i<627; i++) reflections.mix(0,0,1,1,0);
    expect(reflections.left).toBeCloseTo(.26);
    reflections.reset();
    for (let i=0; i<4500; i++) reflections.mix(0,0,1,1,0);
    expect(reflections.left+reflections.right).toBe(0);
  });
  test("six rival slots, air and Doppler, stereo limiter at peak load", () => {
    expect(Object.keys(perspectives)).toHaveLength(7);
    expect(doppler(12000,80,false)).toBeGreaterThan(600);
    expect(doppler(12000,-80,false)).toBeLessThan(600);
    expect(limitScale(.7)).toBe(1);
    expect(100*limitScale(100)).toBeLessThan(.955);
    const scene = new Float32Array(S.length).fill(1);
    for (let i=0; i<6; i++) {
      const id = driverHash("car"+i);
      scene.set([id>>>16,id&65535,1,i/6,550+i*20,.8,1,1,i%5],S.rivals+i*S.stride);
    }
    for (const samples of [{},bank]) {
      const mixer = new Ambience(48000,samples);
      const left = new Float32Array(8000).fill(.81), right = new Float32Array(8000).fill(.81);
      mixer.set(scene);
      mixer.render(left,right,left.length);
      expect(mixer.rivals.every(v=>v.gain>.9)).toBe(true);
      expect(left.every(x=>Math.abs(x)<.956) && right.every(x=>Math.abs(x)<.956)).toBe(true);
      const before = mixer.rivals[0].id;
      const newcomer = driverHash("incoming-"+before);
      scene.set([newcomer>>>16,newcomer&65535],S.rivals);
      mixer.set(scene);
      expect(mixer.rivals[0].id).toBe(before);
      expect(mixer.rivals[0].target).toBe(0);
      mixer.render(left,right,left.length);
      expect(mixer.rivals[0].gain).toBeLessThan(.0005);
      mixer.set(scene);
      expect(mixer.rivals[0].id).toBe(newcomer);
      expect(mixer.rivals[0].gain).toBe(0);
      mixer.reset();
      expect(mixer.rivals.every(v=>v.gain===0)).toBe(true);
    }
  });
});

describe("Score, channel policy and team radio", () => {
  test("bundled score tempo, seven tracks, note counts and pause continuity", async () => {
    const score = readScore(await bytes("StintGrid.mid"),await bytes("StintGrid.sf2"));
    expect(score.ppq).toBe(960);
    expect(score.end/score.ppq).toBeCloseTo(6683.599,3);
    expect(score.presets.length).toBe(7);
    expect(score.tracks.map(events => {
      let count = 0;
      for (let i=0; i<events.length; i+=3) if (events[i+1] < 128 && events[i+2]) count++;
      return count;
    })).toEqual([26343,5452,3980,26240,29770,8364,2322]);
    // The first actual held note remains audible across a suspended rendering quantum.
    const sampler = new Sampler(score,48000);
    sampler.render(new Float32Array(48000),new Float32Array(48000));
    const l = new Float32Array(128), r = new Float32Array(128);
    sampler.render(l,r);
    expect(l.some(x=>Math.abs(x)>.001)).toBe(true);
    // A destroyed context restores the held voices at a new sample rate.
    const rebuilt = new Sampler(score,44100,1);
    l.fill(0);
    rebuilt.render(l,r);
    expect(l.some(x=>Math.abs(x)>.001)).toBe(true);
  });
  test("music, race and hidden/modal policy remain mutually exclusive", () => {
    const state = {prefs:{...defaults,audio:true},musicScreen:false,suspended:false,hidden:false};
    const coordinator = new AudioCoordinator();
    let stops = 0;
    coordinator.stopRadio = () => { stops++; };
    coordinator.sync(state);
    expect(policy(state)).toEqual({engine:true,music:false,radio:true});
    coordinator.sync({...state,musicScreen:true});
    expect(stops).toBe(1);
    expect(policy({...state,musicScreen:true})).toEqual({engine:false,music:true,radio:false});
    expect(policy({...state,hidden:true})).toEqual({engine:false,music:false,radio:false});
    expect(policy({...state,suspended:true,musicScreen:true})).toEqual({engine:false,music:false,radio:false});
  });
  const remoteURL = "https://livetiming.formula1.com/static/radio/1.mp3";
  const clip = {id:"one",driverName:"A",driverID:"A",driverNumber:1,time:1,teamColor:"#AABBCC",remoteURL};
  test("radio normalization, equalizer, active window, token and one play per session", () => {
    const extras = parseExtras({teamRadio:[clip,{...clip,id:"two",time:3,remoteURL:"file:///tmp/1.mp3"}]});
    expect(extras.teamRadio[0].remoteURL).toBe(remoteURL);
    expect(extras.teamRadio[1].remoteURL).toBeUndefined();
    expect(activeRadioAt(extras,3)?.id).toBe("two");
    expect(activeRadioAt(extras,11.001)).toBeUndefined();
    expect([duration(NaN),duration(-1),duration(Infinity)]).toEqual([0,0,0]);
    expect(teamInk("#FFFFFF").color).toBe("#0B0B0B");
    expect(teamInk("#00352F").color).toBe("#F5F5F5");
    for (let i=0;i<5;i++) expect(level(5,i)).toBeWithin(3/14,1.0001);
    const library = new RadioLibrary();
    expect(library.claim(clip)).toBe(true);
    expect(library.claim(clip)).toBe(false);
    const first = library.begin(), second = library.begin();
    expect(first.current()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(second.current()).toBe(true);
    library.reset();
    expect(library.claim(clip)).toBe(true);
  });
  test("verified local audio wins, digest retries once, proxy errors and cache eviction", async () => {
    const old = globalThis.fetch;
    const library = new RadioLibrary(), signal = new AbortController().signal;
    const body = new Uint8Array([1,2,3]);
    const local = {...clip,audioUrl:"/local",audioFile:{path:"audio/1.mp3",bytes:3,sha256:await sha256(body)}};
    const calls: string[] = [];
    try {
      globalThis.fetch = (async (url: string) => {
        calls.push(url);
        if (url==="/local") return new Response(calls.length===1 ? new Uint8Array(3) : body);
        if (url.includes("404.mp3")) return new Response(null,{status:404});
        if (url.includes("empty.mp3")) return new Response(null);
        return new Response(body);
      }) as unknown as typeof fetch;
      expect((await library.resolve(local,signal)).local).toBe(true);
      expect(calls).toEqual(["/local","/local"]);
      const remote = (n: number|string) => library.resolve({...clip,remoteURL:remoteURL.replace("1.mp3",n+".mp3")},signal);
      for (let i=1; i<=24; i++) await remote(i);
      await remote(1);
      expect(calls.length).toBe(26);
      expect(calls[2]).toStartWith("/stint/api/openf1?audio=");
      await remote(25); await remote(1);
      expect(calls.length).toBe(28);
      await expect(remote(404)).rejects.toThrow(messages.http(404));
      await expect(remote("empty")).rejects.toThrow(messages.empty);
      await expect(library.resolve({...clip,remoteURL:undefined},signal)).rejects.toThrow(messages.missing);
    } finally { globalThis.fetch = old; }
  });
});
