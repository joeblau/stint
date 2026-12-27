import { memo, useId } from "react";
import { Volume2, VolumeX } from "lucide-react";
import type { CarState, Channel } from "@stint/replay-core/types";
import type { HUDProps } from "@/lib/viewer";
import { RollingDigits } from "./RollingDigits";
import s from "./Telemetry.module.css";

type TelemetryProps = Pick<HUDProps, "prefs" | "onPreferences" | "reducedMotion" | "replay"> & { car: CarState };

const rpmFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const channels: Record<Channel, string> = {
  speedKPH: "Speed", rpm: "RPM", gear: "Gear", throttle: "Throttle", brake: "Brake", drs: "DRS",
};
const channelKeys = Object.keys(channels) as Channel[];
const clamp = (value: number | null) => Number.isFinite(value) ? Math.min(1, Math.max(0, value!)) : 0;
const rounded = (value: number | null) => Number.isFinite(value) ? Math.round(value!) : null;

function polar(radius: number, angle: number) {
  const rad = angle * Math.PI / 180;
  return [50 + radius * Math.cos(rad), 50 + radius * Math.sin(rad)];
}

function arc(radius: number, angle: number, sweep: number) {
  return "M" + polar(radius, angle) + " A" + radius + " " + radius + " 0 " +
    (Math.abs(sweep) > 180 ? 1 : 0) + " " + (sweep > 0 ? 1 : 0) + " " + polar(radius, angle + sweep);
}

const speedArc = arc(44.4, 135, 270);
const throttleArc = arc(34.2, 135, 128);
const brakeArc = arc(34.2, 405, -128);

const Legends = memo(function Legends() {
  return <g className={s.legends}>
    {["THROTTLE", "BRAKE"].map((legend, index) => Array.from(legend, (char, i) => {
      const angle = (index ? 360 : 180) + (i - (legend.length - 1) / 2) * 4.5;
      const [x, y] = polar(34.2, angle);
      return <text key={legend + i} x={x} y={y} transform={"rotate(" + (angle + 90) + " " + x + " " + y + ")"}>{char}</text>;
    }))}
  </g>;
});

function Dial({ car, mph, speed }: { car: CarState; mph: boolean; speed: number | null }) {
  const id = useId();
  const count = mph ? 5 : 6;
  const step = mph ? 45 : 60;
  const rings = [
    { d: speedArc, width: 9, level: clamp((speed ?? 0) / (step * count)), sweep: 270, gradient: "speed" },
    { d: throttleArc, width: 7, level: clamp(car.throttle), sweep: 128, gradient: "gas" },
    { d: brakeArc, width: 7, level: clamp(car.brake), sweep: 128 },
  ];
  return <svg className={s.dial} viewBox="0 0 100 100" aria-hidden>
    {rings.map(({ d, width, level, sweep, gradient }) => {
      const active = <path d={d} pathLength="1" stroke={gradient ? "white" : "#e10600"}
        strokeDasharray="1 1" strokeDashoffset={1 - level} visibility={level * sweep > .001 ? "visible" : "hidden"} />;
      return (
        <g key={d} fill="none" strokeLinecap="round" strokeWidth={width}>
          <path d={d} stroke="currentColor" strokeOpacity={width === 9 ? .16 : .14} />
          {gradient ? <>
            <mask id={id + gradient} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">{active}</mask>
            <g mask={"url(#" + id + gradient + ")"}>
              <foreignObject width="100" height="100"><div className={s.sweep} data-ring={gradient} /></foreignObject>
            </g>
          </> : active}
        </g>
      );
    })}
    {Array.from({ length: count + 1 }, (_, i) => {
      const angle = 135 + 270 * i / count + (i === 0 ? 4 : i === count ? -9 : 0);
      const tangent = (angle + 90) % 360;
      const [x, y] = polar(44.4, angle);
      const rotation = tangent > 90 && tangent < 270 ? tangent + 180 : tangent;
      return <text key={i} x={x} y={y} transform={"rotate(" + rotation + " " + x + " " + y + ")"}
        data-reached={speed != null && speed > 0 && i * step <= speed}>{i * step}</text>;
    })}
    <Legends />
  </svg>;
}

export function Telemetry({ car, replay, prefs: { audio, units }, reducedMotion, onPreferences }: TelemetryProps) {
  const mph = units === "mph";
  const speed = car.speedKPH == null || !Number.isFinite(car.speedKPH) ? null : car.speedKPH / (mph ? 1.609344 : 1);
  const rpm = rounded(car.rpm);
  const gear = rounded(car.gear);
  const year = Number(replay.startDate?.slice(0, 4)) || replay.manifest?.year || 0;
  const mode = replay.source !== "demo" && year > 0 && year < 2026 ? "DRS" : "BOOST";
  const sources = channelKeys.map(key => (key === "drs" ? mode : channels[key]) + " " + (car.provenance[key] ?? "unknown")).join(" · ");
  const notice = channelKeys.some(key => car.provenance[key] === "estimated") ? "Est"
    : channelKeys.some(key => car.provenance[key] === "derived") ? "Calc" : "";
  const boost = mode + (car.drs == null ? " unavailable" : car.drs ? " on" : " off");
  const unitTitle = mph ? "kilometers per hour" : "miles per hour";
  const reading = speed == null ? "Speed unavailable" : Math.round(speed) + (mph ? " miles per hour" : " kilometers per hour");
  const gearLabel = gear === 0 ? "N" : String(gear ?? "—");
  const pedal = (name: string, value: number | null) => name + (value == null || !Number.isFinite(value) ? " unavailable" : " " + Math.round(clamp(value) * 100) + "%");
  const description = [reading, rpm == null ? "RPM unavailable" : rpm + " RPM", "Gear " + gearLabel, boost, pedal("Throttle", car.throttle), pedal("Brake", car.brake), sources].join(". ");
  return <section className={s.telemetry} data-testid="telemetry-gauge" aria-label={car.driver.name + " telemetry"}
    aria-description={description} title={[car.driver.name, car.driver.team, sources].join(" · ")}>
    <div className={s.gauge}>
      <Dial car={car} mph={mph} speed={speed} />
      <div className={s.stack}>
        <button type="button" className={s.speed} data-testid="telemetry-speed-unit" aria-label="Speed unit"
          aria-description={reading + ". Switch to " + unitTitle} title={"Switch to " + unitTitle}
          onClick={() => onPreferences({ units: mph ? "km/h" : "mph" })}>
          <RollingDigits key={units} value={rounded(speed)} text={String(rounded(speed) ?? "—")} animated={!reducedMotion} />
          <small>{units}</small>
        </button>
        <span className={s.rpm}>
          <RollingDigits value={rpm} text={rpm === null ? "—" : rpmFormat.format(rpm)} animated={!reducedMotion} />
          <small>RPM</small>
        </span>
        <span className={s.boost} data-active={car.drs} role="img" aria-label={boost} title={boost}>{mode}</span>
        <span className={s.gear}>
          <small>Gear</small>
          <RollingDigits value={gear} text={gearLabel} animated={!reducedMotion} />
        </span>
      </div>
      {notice && <span className={s.notice} title={sources}>{notice}</span>}
    </div>
    <button className={s.sound} type="button" data-testid="engine-sound" aria-pressed={audio}
      aria-label={audio ? "Mute engine" : "Listen to engine"}
      aria-description="Play synthesized engine sounds for the selected driver during replay."
      title="Play synthesized engine sounds for the selected driver during replay."
      onClick={() => onPreferences({ audio: !audio })}>
      {audio ? <Volume2 size={17} /> : <VolumeX size={17} />}
    </button>
  </section>;
}
