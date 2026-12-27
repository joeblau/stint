import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLines, Clock, Play, Radio, Square, X } from "lucide-react";
import { activeRadioAt, emptyExtras, eventCount, raceFinished, type TeamRadioClip } from "@stint/replay-core/events";
import type { HUDProps } from "@/lib/viewer";
import { audio } from "@/lib/audio/coordinator";
import { duration, hasPack, level, messages, RadioLibrary, RadioVoice, still, teamInk } from "@/lib/audio/radio";
import { timestamp } from "../hud/format";
import s from "./Events.module.css";
import radioStyles from "./TeamRadio.module.css";

interface Playing {
  id: string;
  elapsed: number;
  duration: number;
  loading: boolean;
  local: boolean;
}

export function useRadio({replay,frame,playing,buffering,seekRevision,selectedDriverId,reducedMotion}: HUDProps) {
  const [library] = useState(() => new RadioLibrary());
  const player = useRef<RadioVoice | null>(null);
  const timer = useRef(0);
  const [current,setCurrent] = useState<Playing | null>(null);
  const [error,setError] = useState<string>();
  const [auto,setAuto] = useState(false);
  const previous = useRef({time:frame.time,seekRevision});

  const stop = useCallback(() => {
    library.stop();
    clearInterval(timer.current);
    player.current?.stop();
    player.current = null;
    audio.race.setSpeaking(false);
    setCurrent(null);
    setError(undefined);
  },[library]);

  const play = useCallback(async (clip: TeamRadioClip) => {
    if (document.hidden || !audio.canPlayRadio) return;
    stop();
    const request = library.begin();
    setCurrent({id:clip.id,elapsed:0,duration:duration(clip.durationSeconds),loading:true,local:hasPack(clip)});
    try {
      const [{ctx}, {data,local}] = await Promise.all([
        audio.race.radioBus().catch(() => { throw Error(messages.start); }),
        library.resolve(clip,request.signal),
      ]);
      if (!request.current()) return;
      const buffer = await ctx.decodeAudioData(data).catch(() => { throw Error(messages.decode); });
      if (!request.current()) return;
      if (!audio.canPlayRadio || document.hidden) return stop();
      const voice = player.current = new RadioVoice(audio.race,buffer,error => {
        if (!request.current()) return;
        stop();
        setError(error);
      });
      await voice.play();
      if (!request.current()) return;
      const poll = () => {
        if (request.current()) setCurrent({id:clip.id,loading:false,local,
          elapsed:voice.elapsed,duration:duration(buffer.duration)});
      };
      poll();
      timer.current = window.setInterval(poll,1000/15);
    } catch (e) {
      if (request.current()) {
        stop();
        setError(e instanceof TypeError ? messages.interrupted : (e as Error).message || messages.start);
      }
    }
  },[library,stop]);

  useEffect(() => {
    audio.stopRadio = stop;
    setAuto(false);
    return () => {
      if (audio.stopRadio === stop) audio.stopRadio = undefined;
      stop();
      library.reset();
    };
  },[replay,stop,library]);
  useEffect(() => { stop(); },[seekRevision,stop]);
  useEffect(() => { if (!playing || buffering) stop(); },[playing,buffering,stop]);
  useEffect(() => {
    const last = previous.current;
    previous.current = {time:frame.time,seekRevision};
    if (!auto || !playing || buffering || document.hidden || !audio.canPlayRadio ||
        last.seekRevision !== seekRevision || frame.time <= last.time) return;
    const clip = activeRadioAt(replay.extras,frame.time,selectedDriverId);
    if (clip && library.claim(clip)) void play(clip);
  },[auto,selectedDriverId,replay,playing,frame.time,buffering,seekRevision,play,library]);

  return {current,error,play,stop,auto,setAuto,reducedMotion};
}

function Equalizer({animate}: {animate: boolean}) {
  const bars = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const children = bars.current!.children;
    const update = () => {
      const t = performance.now()/1000;
      for (let i=0; i<5; i++) (children[i] as HTMLElement).style.transform = "scaleY("+(animate ? level(t,i) : still[i])+")";
    };
    update();
    if (!animate) return;
    const id = window.setInterval(update,1000/24);
    return () => clearInterval(id);
  },[animate]);
  return <span ref={bars} className={radioStyles.bars} aria-hidden="true">
    {still.map((v,i) => <i key={i} style={{transform:"scaleY("+v+")"}} />)}
  </span>;
}

type RadioPanelProps = Pick<HUDProps,"replay"|"frame"|"selectedDriverId"|"onSeek"|"onSelectDriver"> & {
  radio: ReturnType<typeof useRadio>;
};

export function RadioPanel({replay,frame,selectedDriverId,onSeek,onSelectDriver,radio}: RadioPanelProps) {
  const [filtered,setFiltered] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const clips = replay.extras?.teamRadio ?? emptyExtras.teamRadio;
  const count = raceFinished(replay,frame.time) ? clips.length : eventCount(clips,frame.time);
  const visible = clips.slice(0,count).filter(clip => !filtered || clip.driverID === selectedDriverId);
  const status = radio.current ? radio.current.loading ? "SYNC" : "LIVE" :
    clips.some(hasPack) ? "PACK" : clips.length || "FIA";

  useEffect(() => { if (!selectedDriverId) setFiltered(false); },[selectedDriverId]);
  useEffect(() => {
    const list = scroll.current;
    if (!list) return;
    const from = list.scrollTop, distance = list.scrollHeight-list.clientHeight-from;
    if (radio.reducedMotion || distance <= 0) { list.scrollTop = list.scrollHeight; return; }
    let id = 0;
    const start = performance.now();
    const advance = (now: number) => {
      const t = Math.min(1,Math.max(0,(now-start)/250));
      list.scrollTop = from + distance*(1-(1-t)**3);
      if (t<1) id = requestAnimationFrame(advance);
    };
    id = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(id);
  },[visible.at(-1)?.id,filtered,radio.reducedMotion]);

  return <div className={s.panelBody}>
    <div className={s.asOf}>
      <span className={radioStyles.status} data-state={status}><Equalizer animate={status === "LIVE" && !radio.reducedMotion} />{status}</span>
      <time>{timestamp(frame.time)}</time>
      <button type="button" className={s.auto} aria-pressed={radio.auto} data-testid="team-radio-autoplay"
        title="Automatically play new calls from the selected driver"
        onClick={() => {
          if (radio.auto) radio.stop();
          else void audio.race.primeRadio().catch(() => {});
          radio.setAuto(!radio.auto);
        }}>
        <Radio size={13} aria-hidden /> Auto-play
      </button>
    </div>
    {selectedDriverId && <div role="group" aria-label="Radio filter" data-testid="team-radio-filter" className={s.tabs}>
      <button type="button" onClick={() => setFiltered(false)} aria-pressed={!filtered}>All ({count})</button>
      <button type="button" onClick={() => setFiltered(true)} aria-pressed={filtered}>Selected · {selectedDriverId}</button>
    </div>}
    {radio.error && <div role="alert" className={s.error+" "+radioStyles.error}>{radio.error}
      <button type="button" aria-label="Dismiss audio error" onClick={radio.stop}><X size={14} /></button></div>}
    <div className={s.scroll} ref={scroll}>
      {!visible.length && <div className={s.empty} data-testid="team-radio-empty">
        <AudioLines size={24} aria-hidden />
        <p>{!clips.length ? "This replay has no team radio." : filtered && count ?
          "No calls from "+selectedDriverId+" yet." : "No radio calls yet. "+clips.length+" in this replay."}</p>
        {filtered && !!count && <button type="button" className={s.auto} onClick={() => setFiltered(false)}>Show All ({count})</button>}
      </div>}
      {visible.map(clip => {
        const active = radio.current?.id === clip.id ? radio.current : null;
        const available = replay.drivers.some(driver => driver.id === clip.driverID);
        const seconds = duration(active?.duration || clip.durationSeconds);
        const caption = seconds ? seconds < 60 ? Math.ceil(seconds)+"s" : timestamp(seconds) : "audio";
        const local = active ? active.local : hasPack(clip);
        const canPlay = local || !!clip.remoteURL;
        return <article key={clip.id} className={s.clip+" "+radioStyles.bubble}>
          <div className={s.clipMeta}>
            <button type="button" className={s.driver} disabled={!available} data-testid={"radio-driver-"+clip.id}
              onClick={() => onSelectDriver(clip.driverID)} title={"Select "+clip.driverName}>
              <b style={teamInk(clip.teamColor)}>{clip.driverID}</b><span>{clip.driverName}</span>
            </button>
            {clip.time > replay.duration ? <time>Post-race</time> :
              <button type="button" className={s.jump} title={"Jump to "+timestamp(clip.time)}
                data-testid={"radio-seek-"+clip.id} onClick={() => onSeek(clip.time)}>
                <Clock size={11} aria-hidden />{timestamp(clip.time)}
              </button>}
          </div>
          <p>{clip.transcript?.trim() || "Pit wall transmission · "+caption}</p>
          <div className={s.audio}>
            <button type="button" disabled={!canPlay} aria-label={(active ? "Stop " : "Play ")+clip.driverName+" radio"}
              data-testid={"radio-play-"+clip.id} data-playing={!!active}
              onClick={() => active ? radio.stop() : void radio.play(clip)}>
              {active ? <Square size={10} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
            </button>
            <span>{local ? "Pack Audio" : canPlay ? "Stream" : "Audio unavailable"}</span>
            <progress aria-label="Audio progress" value={active && seconds ? active.elapsed/seconds : 0} max={1} />
            <time>{active ? timestamp(active.elapsed)+" / " : ""}{caption}</time>
          </div>
        </article>;
      })}
    </div>
  </div>;
}
