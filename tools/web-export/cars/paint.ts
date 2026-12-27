import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse, type Font } from 'opentype.js';
import sharp from 'sharp';
import type { Driver } from '@stint/replay-core/types';

/**
 * Portable counterpart to CarLivery.swift for builds without a baked MiamiFleet.
 * The UV islands are baked into the repository's car-*.meshbin files.
 */
const palettes: Record<string, [string, string, string]> = {
  McLaren: ['#ff8200', '#191d25', '#64dbff'],
  Ferrari: ['#ec1526', '#fbf8f0', '#ffd043'],
  'Red Bull Racing': ['#1c3570', '#e62642', '#ffce21'],
  Mercedes: ['#bbc5ca', '#151f26', '#00f5cf'],
  'Aston Martin': ['#008269', '#00382f', '#d0fc32'],
  Alpine: ['#175ae3', '#ff91c7', '#fff'],
  Williams: ['#194ccb', '#062054', '#46f3ff'],
  Haas: ['#f0f1ed', '#20232b', '#f92c34'],
  'Racing Bulls': ['#f3f6fa', '#284eee', '#fc234a'],
  Audi: ['#bec3c9', '#18191e', '#ff3819'],
  Cadillac: ['#24262c', '#e3e1dc', '#cda766'],
};

const carbon = '#242631',
  dark = '#10121a',
  white = '#fffdf6';

function svg(body: string, size = 512) {
  return Buffer.from(
    `<svg width="${size}" height="${size}" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">${body}</svg>`,
  );
}

function rect(c: string, x: number, y: number, w: number, h: number) {
  return `<rect fill="${c}" x="${x}" y="${y}" width="${w}" height="${h}"/>`;
}

function repeat(n: number, f: (index: number) => string) {
  return Array.from({ length: n }, (_, i) => f(i)).join('');
}

// Convert glyphs to paths before rasterizing. Font discovery in librsvg varies by host.
let barlow: Font | undefined;
function lettering(value: string, x: number, y: number, size: number, rotate = false) {
  if (!barlow) {
    const file = resolve(
      import.meta.dir,
      '../../../workers/node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-900-normal.woff',
    );
    barlow = parse(Uint8Array.from(readFileSync(file)).buffer);
  }
  const width = barlow.getAdvanceWidth(value, size);
  const glyphs = barlow.getPath(value, -width / 2, 0, size);
  const { y1, y2 } = glyphs.getBoundingBox();
  const transform =
    'translate(' +
    x +
    ' ' +
    y +
    ')' +
    (rotate ? ' rotate(180) scale(.68 1)' : '') +
    ' translate(0 ' +
    -(y1 + y2) / 2 +
    ')';
  return '<path fill="' + white + '" transform="' + transform + '" d="' + glyphs.toPathData(2) + '"/>';
}

export function paint(driver: Driver, teammate: boolean) {
  const [base, ink, accent] = palettes[driver.team] ?? [driver.color, '#1e2432', '#f6f7fa'];
  if (!/^[A-Z0-9]{2,4}$/.test(driver.id) || !/^#[0-9a-f]{6}$/i.test(base))
    throw new Error('Invalid catalog livery ' + driver.id);
  const swatches = [
    base,
    ink,
    accent,
    carbon,
    dark,
    '#898d98',
    white,
    '#ff2016',
    teammate ? '#21c9ff' : '#fff225',
    '#09264d',
    teammate ? '#dcff00' : dark,
  ];
  return svg(`
    ${rect(base, 0, 0, 512, 512)}
    <path fill="${ink}" d="M0 48L53 72 40 159 0 199Z M0 206L32 251 125 432 0 432Z M256 80L185 153 115 276 77 403 256 403Z"/>
    <path fill="${accent}" d="M13 211L46 260 125 414 46 273Z M191 114L173 156 102 286 86 352 120 267 205 121Z"/>
    <path fill="${carbon}" d="M256 139L163 232 106 391 256 391Z"/>
    ${repeat(6, (i) => `<path fill="${carbon}" d="M${60 + 3 * i} ${181 + 9 * i}l33 -11 -4 4 -26 10Z"/>`)}
    ${rect(ink, 256, 0, 128, 254)}
    <path fill="${accent}" d="M309 0H331L372 254H268Z"/>
    <path fill="${base}" d="M312 0H328L367 254H273Z"/>
    ${rect(base, 256, 212, 128, 42)}
    <path fill="${dark}" d="M301 79H339L345 150H295Z"/>
    ${rect(teammate ? '#28d0ff' : '#ffe728', 384, 0, 128, 254)}
    ${rect(dark, 430, 0, 36, 85)}${rect(base, 437, 0, 22, 85)}
    <path fill="${white}" d="M384 51L448 66 512 51V68L448 81 384 68Z"/>
    ${rect('#193352', 384, 83, 128, 43)}${rect(dark, 384, 128, 128, 8)}
    ${rect(base, 384, 157, 128, 97)}${rect(white, 384, 167, 128, 8)}
    ${rect(dark, 256, 254, 256, 192)}${rect(accent, 256, 311, 256, 5)}
    ${rect(base, 256, 340, 256, 10)}${rect(accent, 256, 371, 256, 4)}${rect(ink, 256, 388, 256, 13)}
    ${[256, 470].map((x) => rect(base, x, 254, 42, 57) + rect(base, x, 328, 42, 118) + rect(accent, x, 348, 42, 9)).join('')}
    ${lettering(String(driver.number), 320, 115, 58, true)}
    ${lettering(driver.id, 384, 288, 44)}
    ${swatches.map((c, i) => rect(c, i * 32, 448, 32, 64)).join('')}`);
}

export function wheelPaint(moving = false) {
  const disc = (radius: number, fill: string) => `<circle r="${radius}" fill="${fill}"/>`;
  return svg(`<g transform="translate(256 256)">
    ${disc(370, '#222328')}${disc(226, '#14151a')}${disc(212, '#ffda29')}${disc(205, '#191a20')}
    ${disc(164, '#ffda29')}${disc(160, '#101118')}${disc(152, '#888993')}${disc(148, '#171922')}
    ${disc(137, moving ? '#252831' : '#3c404a')}
    ${
      moving
        ? disc(194, '#998339') + disc(180, '#191a20') + disc(164, '#ffda29') + disc(160, '#24262c')
        : repeat(
            36,
            (i) =>
              `<g transform="rotate(${10 * i})">${rect('#10131a', -6, 57, 12, 76)}${i % 9 < 5 ? rect('#ffdb30', -12, 175, 23, 20) : ''}</g>`,
          )
    }
    ${disc(74, '#22242b')}${disc(59, '#646974')}${disc(51, '#181a22')}${disc(37, '#dd4122')}${disc(25, '#121319')}
  </g>`);
}

export function roughnessMap() {
  const rm = [
    [58, 72],
    [68, 62],
    [56, 78],
    [134, 0],
    [168, 10],
    [52, 238],
    [64, 32],
    [46, 36],
    [44, 72],
    [18, 224],
    [72, 42],
  ];
  return sharp(
    svg(
      rect('rgb(255,62,68)', 0, 0, 512, 512) +
        rm.map(([r, m], i) => rect(`rgb(255,${r},${m})`, i * 32, 448, 32, 64)).join(''),
      128,
    ),
  )
    .removeAlpha()
    .png()
    .toBuffer();
}
