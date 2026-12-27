export const StintPalette = {
  red: "#E10600", trackBlack: "#0B0B0B", asphalt: "#1F1F1F", pitGray: "#A7A7A7",
  white: "#F5F5F5", telemetryActive: "#69C98F", telemetryActiveLight: "#16804A",
} as const;
export function parseHexColor(value: string) {
  return /^#?[0-9a-f]{6}$/i.test(value) ? "#" + value.slice(-6).toUpperCase() : "#FFFFFF";
}
export function relativeLuminance(hex: string) {
  const color = parseHexColor(hex);
  const [r, g, b] = [1,3,5].map(offset => {
    const v = parseInt(color.slice(offset, offset+2), 16) / 255;
    return v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
  });
  return .2126*r + .7152*g + .0722*b;
}
export const contrastInk = (hex: string) => relativeLuminance(hex) > .6 ? StintPalette.trackBlack : StintPalette.white;
export function computeHUDLayout(width: number) {
  const compact = width < 800;
  const standingsWidth = compact ? 155 : 245;
  return { compact, edgeInset: 16, standingsWidth,
    playerWidth: Math.min(430, Math.max(240, width - 2*(standingsWidth + 28))),
    telemetryGaugeDiameter: compact ? 170 : 210, scheduleWidth: compact ? 210 : 290,
    detailWidth: compact ? 190 : 245 };
}
