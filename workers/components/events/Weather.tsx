import { ArrowUp, Cloud, CloudRain, CloudRainWind, CloudSun, MoonStar, Sun } from "lucide-react";
import type { HUDProps } from "@/lib/viewer";
import { bearingLabel, clamp, skyState } from "./weatherMath";
import s from "./Events.module.css";

const options = [
  { value: "auto", label: "Live Pack", id: "live-pack", icon: CloudSun },
  { value: "clear", label: "Clear", id: "clear", icon: Sun },
  { value: "overcast", label: "Overcast", id: "overcast", icon: Cloud },
  { value: "lightRain", label: "Rain", id: "rain", icon: CloudRain },
  { value: "heavyRain", label: "Heavy Rain", id: "heavy-rain", icon: CloudRainWind },
] as const;

type Conditions = Pick<HUDProps, "weather" | "weatherOverride"> & { day: boolean };

export function conditions({ weather, weatherOverride, day }: Conditions) {
  if (!weather) return { label: "Dry Track", detail: "No weather telemetry", icon: day ? Sun : MoonStar };
  const { rain, wet, cloudy, hot } = skyState(weather, day);
  const intensity = " · " + Math.max(1, Math.round(rain * 100)) + "% intensity";
  if (rain >= .7) return { label: "Heavy Rain", detail: "Wet track" + intensity, icon: CloudRainWind };
  if (wet) return { label: rain < .35 ? "Light Rain" : "Rain", detail: "Damp track" + intensity, icon: CloudRain };
  if (weatherOverride === "overcast" || cloudy) return { label: "Overcast", detail: "Cloud cover · Dry track", icon: Cloud };
  if (hot) return { label: "Hot & Clear", detail: "High track temperature", icon: Sun };
  if (day) return { label: "Clear", detail: "Dry track conditions", icon: Sun };
  return { label: "Clear Night", detail: "Dry night conditions", icon: MoonStar };
}

function measurement(value: number | undefined, unit: string, digits = 1) {
  return Number.isFinite(value) ? value!.toFixed(digits) + unit : "—";
}

export function WeatherPanel(props: Conditions & Pick<HUDProps, "onWeather"> & { hasFeed: boolean }) {
  const { weather, weatherOverride, onWeather, hasFeed } = props;
  const { icon: Icon, label, detail } = conditions(props);
  const preview = weatherOverride !== "auto";
  const source = preview ? "PREVIEW" : hasFeed ? "RACE PACK" : "SIMULATED";
  const hot = !!weather && Number.isFinite(weather.trackTemperature) && weather.trackTemperature >= 43;
  const metrics = [
    ["Track", measurement(weather?.trackTemperature, "°C"), hot ? "Hot surface" : "Asphalt"],
    ["Air", measurement(weather?.airTemperature, "°C"), "Ambient"],
    ["Humidity", weather && Number.isFinite(weather.humidity) ? Math.round(clamp(weather.humidity, 0, 100)) + "%" : "—",
      measurement(weather?.pressure, "", 0) + " hPa"],
    ["Wind", measurement(weather && Number.isFinite(weather.windSpeed) ? Math.max(0, weather.windSpeed) : undefined, " m/s"), bearingLabel(weather?.windDirection)],
  ];
  return (
    <div className={s.weather}>
      <div className={s.condition} data-testid="weather-condition-summary" role="group"
        aria-label={[source, label, detail].join(", ")} data-wet={(weather?.rainfall ?? 0) > .01}>
        <Icon size={32} strokeWidth={1.6} aria-hidden />
        <div>
          <span className={s.kicker} data-testid="weather-source-badge" data-source={source}>{source}</span>
          <h3>{label}</h3>
          <p className={s.note}>{detail}</p>
        </div>
      </div>
      <dl className={s.weatherData}>
        {metrics.map(([name, value, caption]) => <div key={name} aria-label={[name, value, caption].join(", ")}>
          <dt>{name}</dt>
          <dd data-hot={name === "Track" && hot}>{value}</dd>
          <dd>
            {name === "Wind" && weather && Number.isFinite(weather.windDirection) &&
              <ArrowUp size={13} aria-hidden style={{ transform: "rotate(" + weather.windDirection + "deg)" }} />}
            {caption}
          </dd>
        </div>)}
      </dl>
      <div className={s.presets} role="group" aria-label="Weather override">
        {options.map(({value, label: name, id, icon: Glyph}) => (
          <button key={value} type="button" data-testid={"weather-override-" + id} aria-pressed={weatherOverride === value}
            aria-label={name} onClick={() => onWeather(value)}>
            <Glyph size={16} aria-hidden />{name}
            {value === "auto" && !hasFeed && <small>No feed</small>}
          </button>
        ))}
      </div>
      <p className={s.note}>{preview
        ? "Manual override changes the weather. Lap times and car positions stay unchanged."
        : hasFeed ? "Readings follow the replay. Cloud cover is estimated."
        : "No weather readings. Choose a preset to preview track conditions."}</p>
    </div>
  );
}
