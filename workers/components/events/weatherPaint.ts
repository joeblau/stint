import { clamp, modulo, scatter, type skyState } from "./weatherMath";

type Sky = ReturnType<typeof skyState>;
type Context = CanvasRenderingContext2D;

function haze(ctx: Context, width: number, height: number, color: string, strength: number) {
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, "transparent");
  ctx.globalAlpha = strength;
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
}

function heat(ctx: Context, w: number, h: number, temperature: number) {
  ctx.globalAlpha = .42 + .58 * clamp((temperature - 43) / 16);
  const wash = ctx.createLinearGradient(0, 0, 0, h * .32);
  wash.addColorStop(0, "#ffc4701c");
  wash.addColorStop(.48, "#ffad520b");
  wash.addColorStop(1, "transparent");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, w, h * .32);
  const glare = ctx.createRadialGradient(w * .5, -h * .08, 0, w * .5, -h * .08, Math.max(w, h) * .52);
  glare.addColorStop(0, "#ffde9e21");
  glare.addColorStop(.55, "#ffbd660d");
  glare.addColorStop(1, "transparent");
  ctx.fillStyle = glare;
  ctx.fillRect(0, 0, w, h);
}

function band(ctx: Context, x: number, y: number, rx: number, ry: number, angle: number, opacity: number, color: string) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(rx, ry);
  const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  shadow.addColorStop(0, color);
  shadow.addColorStop(1, "transparent");
  ctx.fillStyle = shadow;
  ctx.globalAlpha = opacity;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function clouds(ctx: Context, w: number, h: number, sky: Sky, time: number, fade: number) {
  const { day, rain, wet, humidity, wind, x, y } = sky;
  const ramp = clamp((humidity - 72) / 26);
  const strength = wet ? Math.max(.35 + .65 * ramp, (.45 + .55 * rain) * fade) : .38 + .62 * ramp;
  ctx.fillStyle = "#334051";
  ctx.globalAlpha = (day ? .055 : .08) * strength;
  ctx.fillRect(0, 0, w, h);
  haze(ctx, w, h * .34, "#a5b2c7", (day ? .09 : .12) * strength);
  const diag = Math.hypot(w, h);
  const pad = .42 * diag;
  const travel = (6 + Math.min(wind, 16) * .95) * time;
  for (let i = 0; i < 6; i++) {
    const seed = i * 6;
    const width = w + 2 * pad, height = h + 2 * pad;
    const cx = modulo(scatter(seed) * width + travel * x, width) - pad;
    const cy = modulo(scatter(seed + 1) * height + travel * y, height) - pad;
    const radius = diag * (.24 + .18 * scatter(seed + 2));
    band(ctx, cx, cy, radius, radius * (.34 + .18 * scatter(seed + 3)), Math.atan2(y, x) + .32 * scatter(seed + 4) - .16,
      (day ? .105 : .135) * strength * (.68 + .32 * scatter(seed + 5)), "#111a29");
  }
}

function mist(ctx: Context, w: number, h: number, { day, rain }: Sky, fade: number) {
  const intensity = Math.pow(rain, .78) * fade;
  ctx.fillStyle = day ? "#51677e" : "#273c54";
  ctx.globalAlpha = (day ? .085 + .145 * intensity : .10 + .14 * intensity) * fade;
  ctx.fillRect(0, 0, w, h);
  haze(ctx, w, h * .34, "#d7e8f9", (.12 + .16 * intensity) * fade);
  const vignette = ctx.createRadialGradient(.5 * w, .48 * h, .3 * Math.min(w, h), .5 * w, .48 * h, .62 * Math.hypot(w, h));
  vignette.addColorStop(0, "transparent");
  vignette.addColorStop(1, "#0b1828");
  ctx.fillStyle = vignette;
  ctx.globalAlpha = (day ? .19 : .30) * (.42 + .58 * intensity) * fade;
  ctx.fillRect(0, 0, w, h);
}

const layers = [
  { min: 55, max: 240, size: 10, range: 10, speed: 410, variation: 210, width: .55, day: [.12, .19], night: [.10, .18] },
  { min: 38, max: 175, size: 18, range: 16, speed: 700, variation: 360, width: .8, day: [.16, .27], night: [.15, .27] },
  { min: 18, max: 84, size: 28, range: 24, speed: 1080, variation: 500, width: 1.05, day: [.18, .34], night: [.18, .38] },
];

function streaks(ctx: Context, w: number, h: number, sky: Sky, time: number, area: number, fade: number) {
  const curve = Math.pow(sky.rain, .72);
  const factor = clamp(area, .55, 1.45) * (1 + .28 * Math.min(1, sky.wind / 14));
  const slant = Math.tan(sky.slant);
  ctx.strokeStyle = sky.day ? "#e0f0ff" : "#b8d9ff";
  ctx.lineCap = "round";
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    const count = Math.round((layer.min + (layer.max - layer.min) * curve) * factor);
    ctx.lineWidth = layer.width + (i === 2 ? .18 * curve : 0);
    for (let pass = 0; pass < (i === 2 ? 3 : 2); pass++) {
      ctx.globalAlpha = (sky.day ? layer.day : layer.night)[Math.min(pass, 1)] * fade;
      ctx.beginPath();
      for (let j = 0; j < count; j++) {
        const seed = 128 + i * 2048 + j * 4;
        if (pass !== 2 && Number(scatter(seed) > .7) !== pass) continue;
        const length = layer.size + scatter(seed + 1) * layer.range;
        const distance = time * (layer.speed + scatter(seed + 2) * layer.variation) + scatter(seed + 3) * (h + 110);
        const lap = Math.floor(distance / (h + 110));
        const y = modulo(distance, h + 110) - 55;
        const x = modulo(scatter(seed + 23 + lap * 131) * (w + 110) + y * slant, w + 110) - 55;
        const start = pass === 2 ? length * .58 : 0;
        ctx.moveTo(x + start * slant, y + start);
        ctx.lineTo(x + length * slant, y + length);
      }
      ctx.stroke();
    }
  }
}

const cutoffs = [.72, .44, .2, .04];
function splashes(ctx: Context, w: number, h: number, rain: number, time: number, area: number) {
  const intensity = clamp((rain - .35) / .65);
  const count = Math.round((12 + 30 * intensity) * clamp(area, .6, 1.4));
  ctx.lineWidth = .75;
  ctx.fillStyle = ctx.strokeStyle = "#d6edff";
  for (let pass = 0; pass <= 4; pass++) {
    ctx.beginPath();
    ctx.globalAlpha = pass === 4 ? .54 : .55 * cutoffs[pass];
    for (let i = 0; i < count; i++) {
      const seed = 6144 + i * 4;
      const clock = time / (.46 + scatter(seed) * .44) + scatter(seed + 1);
      const cycle = Math.floor(clock), life = clock - cycle;
      const alpha = life < .14 ? life / .14 : Math.pow(1 - (life - .14) / .86, 1.55);
      if (pass === 4 ? life >= .22 : alpha < cutoffs[pass] || pass > 0 && alpha >= cutoffs[pass - 1]) continue;
      const x = w * (.04 + .92 * scatter(seed + 2 + cycle * 37));
      const yNorm = .42 + .55 * Math.pow(scatter(seed + 3 + cycle * 37), .8);
      const y = h * yNorm, depth = .68 + .52 * ((yNorm - .42) / .55);
      if (pass === 4) {
        const cy = y - 2.2 * (life / .22) * depth;
        ctx.moveTo(x + 1.1 * depth, cy);
        ctx.arc(x, cy, 1.1 * depth, 0, 2 * Math.PI);
      } else {
        const rx = (2.2 + (8.5 + 3.5 * intensity) * (1 - (1 - life) ** 2)) * depth;
        ctx.moveTo(x + rx, y);
        ctx.ellipse(x, y, rx, rx * .34, 0, 0, 2 * Math.PI);
      }
    }
    if (pass === 4) ctx.fill();
    else ctx.stroke();
  }
}

/** Painter's order is stable for any paused time, forward playback or reverse seek. */
export function paintWeather(ctx: Context, w: number, h: number, sky: Sky, time: number, reducedMotion: boolean) {
  const fade = clamp((sky.rain - .01) / .14);
  ctx.clearRect(0, 0, w, h);
  if (sky.hot) heat(ctx, w, h, sky.temperature);
  if (sky.cloudy) clouds(ctx, w, h, sky, reducedMotion ? 0 : time, fade);
  if (!sky.wet) return;
  mist(ctx, w, h, sky, fade);
  if (reducedMotion) {
    for (let i = 0; i < 5; i++) {
      band(ctx, w * (.1 + i * .2), h / 2, w * .14, h * .88, -sky.slant,
        (sky.day ? .085 : .095) * (.45 + .55 * sky.rain) * fade, "#c4def6");
    }
  } else {
    const area = Math.sqrt(w * h / (1280 * 800));
    streaks(ctx, w, h, sky, time, area, fade);
    if (sky.rain > .35) splashes(ctx, w, h, sky.rain, time, area);
  }
}
