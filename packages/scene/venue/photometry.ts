// All venue coordinates are metres. Store radiance in pre-exposed working units so
// full daylight and LED luminaires both fit in half-float render attachments.
export function incidentLight(daylight: number, elevation: number, cloud: number) {
  const altitude = Math.sin((Math.max(0, elevation) * Math.PI) / 180);
  const sunLux = altitude > 0 ? 110_000 * Math.exp(-0.16 / Math.max(0.025, altitude)) : 0;
  const directLux = daylight * sunLux * (1 - cloud) ** 2 + (1 - daylight) * 0.25;
  const skyLux =
    daylight * (8_000 + 14_000 * cloud) * Math.max(0.04, Math.sqrt(altitude)) + (1 - daylight) * 0.3;
  // Floodlit tracks meter around 1,200 lux. Anchor daytime exposure to outdoor
  // illumination and let the image meter handle cuts, tunnels and local shade.
  const workingScale = 3.2 / Math.max(1_200, directLux * altitude + skyLux);
  return { directLux, skyLux, workingScale };
}

export function adaptExposure(previous: number, target: number, seconds: number) {
  if (!Number.isFinite(previous)) return target;
  const rate = target < previous ? 3.5 : 1.35;
  return Math.exp(
    Math.log(previous) +
      (Math.log(target) - Math.log(previous)) * (1 - Math.exp(-rate * Math.max(0, seconds))),
  );
}

/** The dry reference dome is graded at 0.62. Adjust its IBL in proportion to
 * incident sky illuminance as the direct sun is lost behind cloud or the horizon.
 * The night dome itself is about 1% as bright as the daytime sky. */
export function environmentGain(daylight: number, elevation: number, skyLux: number, workingScale: number) {
  const clear = incidentLight(1, elevation, 0);
  const relativeDome = daylight + (1 - daylight) * .01;
  return .62 * skyLux * workingScale / (clear.skyLux * clear.workingScale * relativeDome);
}
