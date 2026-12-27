import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { AudioLines, Clock, Play, Radio, Square, X } from "lucide-react";
import { activeRadioAt, emptyExtras, eventCount, raceFinished, type TeamRadioClip } from "@stint/replay-core/events";
import type { HUDProps } from "@/lib/viewer";
import { audio } from "@/lib/audio/coordinator";
import {
  duration, hasPack, level, MAX_RADIO_DECODE_SECONDS, messages, RadioLibrary, RadioVoice, still, teamInk,
  validateDecodedRadio,
} from "@/lib/audio/radio";
import { timestamp } from "../hud/format";
import { computeVirtualWindow, DEFAULT_VIEWPORT_HEIGHT, TEAM_RADIO_EAGER_LIMIT } from "./inspector";
import s from "./Events.module.css";
import radioStyles from "./TeamRadio.module.css";

export const MAX_RADIO_DURATION_SECONDS = MAX_RADIO_DECODE_SECONDS;
export const RADIO_TOO_LONG_MESSAGE = messages.tooLong;
const RADIO_ROW_HEIGHT = 120;

export function validateDecodedRadioDuration(
  buffer: Pick<AudioBuffer, "duration"> & Partial<Pick<AudioBuffer, "length" | "numberOfChannels" | "sampleRate">>,
): number {
  return validateDecodedRadio(buffer);
}

interface Playing {
  id: string;
  key: string;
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

  const play = useCallback(async (clip: TeamRadioClip, key = clip.id) => {
    if (document.hidden || !audio.canPlayRadio) return;
    stop();
    const request = library.begin();
    setCurrent({id:clip.id,key,elapsed:0,duration:duration(clip.durationSeconds),loading:true,local:hasPack(clip)});
    try {
      const [{ctx}, {data,local}] = await Promise.all([
        audio.race.radioBus().catch(() => { throw Error(messages.start); }),
        library.resolve(clip,request.signal),
      ]);
      if (!request.current()) return;
      const buffer = await ctx.decodeAudioData(data).catch(() => { throw Error(messages.decode); });
      if (!request.current()) return;
      const decodedDuration = validateDecodedRadioDuration(buffer);
      if (!audio.canPlayRadio || document.hidden) return stop();
      const voice = player.current = new RadioVoice(audio.race,buffer,error => {
        if (!request.current()) return;
        stop();
        setError(error);
      });
      await voice.play();
      if (!request.current()) return;
      const poll = () => {
        if (request.current()) setCurrent({id:clip.id,key,loading:false,local,
          elapsed:voice.elapsed,duration:duration(decodedDuration)});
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
  const animatingBottom = useRef(false);
  const [viewport,setViewport] = useState({top:0,height:DEFAULT_VIEWPORT_HEIGHT,pinned:true});
  const clips = replay.extras?.teamRadio ?? emptyExtras.teamRadio;
  const count = raceFinished(replay,frame.time) ? clips.length : eventCount(clips,frame.time);
  const keyedClips = useMemo(() => {
    const seen = new Map<string, number>();
    return clips.map((clip) => {
      const occurrence = seen.get(clip.id) ?? 0;
      seen.set(clip.id, occurrence + 1);
      return { clip, key: occurrence === 0 ? clip.id : `${clip.id}#${occurrence}` };
    });
  }, [clips]);
  const visible = useMemo(() => {
    const prefix = keyedClips.slice(0, count);
    return filtered ? prefix.filter(({ clip }) => clip.driverID === selectedDriverId) : prefix;
  }, [keyedClips, count, filtered, selectedDriverId]);
  const driverIds = useMemo(() => new Set(replay.drivers.map((driver) => driver.id)), [replay.drivers]);
  const status = radio.current ? radio.current.loading ? "SYNC" : "LIVE" :
    clips.some(hasPack) ? "PACK" : clips.length || "FIA";

  useEffect(() => { if (!selectedDriverId) setFiltered(false); },[selectedDriverId]);
  useEffect(() => { setViewport((prev) => (prev.pinned ? prev : { ...prev, pinned: true })); }, [replay, filtered]);

  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => {
      const height = el.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
      setViewport((prev) => (prev.height === height ? prev : { ...prev, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const total = visible.length;
  const effectiveScrollTop = viewport.pinned ? Infinity : viewport.top;
  const win = computeVirtualWindow({
    total,
    scrollTop: effectiveScrollTop,
    viewportHeight: viewport.height,
    rowHeight: RADIO_ROW_HEIGHT,
    eagerLimit: TEAM_RADIO_EAGER_LIMIT,
  });

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    if (total <= TEAM_RADIO_EAGER_LIMIT || animatingBottom.current) return;
    const el = event.currentTarget;
    const nextTop = el.scrollTop;
    const nextHeight = el.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    const atBottom = el.scrollHeight - el.clientHeight - nextTop <= 8;
    setViewport((prev) => {
      const prevWin = computeVirtualWindow({
        total,
        scrollTop: prev.pinned ? Infinity : prev.top,
        viewportHeight: prev.height,
        rowHeight: RADIO_ROW_HEIGHT,
        eagerLimit: TEAM_RADIO_EAGER_LIMIT,
      });
      const nextWin = computeVirtualWindow({
        total,
        scrollTop: atBottom ? Infinity : nextTop,
        viewportHeight: nextHeight,
        rowHeight: RADIO_ROW_HEIGHT,
        eagerLimit: TEAM_RADIO_EAGER_LIMIT,
      });
      if (prevWin.start === nextWin.start && prevWin.end === nextWin.end &&
          prev.height === nextHeight && prev.pinned === atBottom) return prev;
      return { top: nextTop, height: nextHeight, pinned: atBottom };
    });
  }, [total]);

  const lastKey = visible.at(-1)?.key;
  useEffect(() => {
    const list = scroll.current;
    if (!list) return;
    setViewport((prev) => (prev.pinned ? prev : { ...prev, pinned: true }));
    const from = list.scrollTop, distance = list.scrollHeight - list.clientHeight - from;
    const maxAnimated = (list.clientHeight || DEFAULT_VIEWPORT_HEIGHT) * 3;
    if (radio.reducedMotion || distance <= 0 || distance > maxAnimated) {
      animatingBottom.current = false;
      list.scrollTop = list.scrollHeight;
      return;
    }
    let id = 0;
    animatingBottom.current = true;
    const start = performance.now();
    const advance = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / 250));
      list.scrollTop = from + distance * (1 - (1 - t) ** 3);
      if (t < 1) id = requestAnimationFrame(advance);
      else animatingBottom.current = false;
    };
    id = requestAnimationFrame(advance);
    return () => {
      animatingBottom.current = false;
      cancelAnimationFrame(id);
    };
  }, [lastKey, filtered, radio.reducedMotion]);

  useEffect(() => {
    const list = scroll.current;
    if (!list || !viewport.pinned || animatingBottom.current || !win.virtualized) return;
    list.scrollTop = list.scrollHeight;
  }, [win.end, viewport.pinned, win.virtualized]);

  const renderedClips = visible.slice(win.start, win.end).map(({ clip, key }) => {
    const active = radio.current?.key === key ? radio.current : null;
    const available = driverIds.has(clip.driverID);
    const seconds = duration(active?.duration || clip.durationSeconds);
    const caption = seconds ? seconds < 60 ? Math.ceil(seconds)+"s" : timestamp(seconds) : "audio";
    const local = active ? active.local : hasPack(clip);
    const canPlay = local || !!clip.remoteURL;
    return <article key={key} className={s.clip+" "+radioStyles.bubble}>
      <div className={s.clipMeta}>
        <button type="button" className={s.driver} disabled={!available} data-testid={"radio-driver-"+key}
          onClick={() => onSelectDriver(clip.driverID)} title={"Select "+clip.driverName}>
          <b style={teamInk(clip.teamColor)}>{clip.driverID}</b><span>{clip.driverName}</span>
        </button>
        {clip.time > replay.duration ? <time>Post-race</time> :
          <button type="button" className={s.jump} title={"Jump to "+timestamp(clip.time)}
            data-testid={"radio-seek-"+key} onClick={() => onSeek(clip.time)}>
            <Clock size={11} aria-hidden />{timestamp(clip.time)}
          </button>}
      </div>
      <p>{clip.transcript?.trim() || "Pit wall transmission · "+caption}</p>
      <div className={s.audio}>
        <button type="button" disabled={!canPlay} aria-label={(active ? "Stop " : "Play ")+clip.driverName+" radio"}
          data-testid={"radio-play-"+key} data-playing={!!active}
          onClick={() => active ? radio.stop() : void radio.play(clip, key)}>
          {active ? <Square size={10} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
        </button>
        <span>{local ? "Pack Audio" : canPlay ? "Stream" : "Audio unavailable"}</span>
        <progress aria-label="Audio progress" value={active && seconds ? active.elapsed/seconds : 0} max={1} />
        <time>{active ? timestamp(active.elapsed)+" / " : ""}{caption}</time>
      </div>
    </article>;
  });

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
    <div className={s.scroll} ref={scroll} onScroll={onScroll}>
      {!visible.length ? <div className={s.empty} data-testid="team-radio-empty">
        <AudioLines size={24} aria-hidden />
        <p>{!clips.length ? "This replay has no team radio." : filtered && count ?
          "No calls from "+selectedDriverId+" yet." : "No radio calls yet. "+clips.length+" in this replay."}</p>
        {filtered && !!count && <button type="button" className={s.auto} onClick={() => setFiltered(false)}>Show All ({count})</button>}
      </div> : win.virtualized ? (
        <div
          data-virtualized="true"
          data-total-count={total}
          style={{ paddingTop: win.paddingTop, paddingBottom: win.paddingBottom }}
        >
          {renderedClips}
        </div>
      ) : renderedClips}
    </div>
  </div>;
}
