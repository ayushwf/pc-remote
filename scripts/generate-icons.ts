/**
 * Generates every icon (agent app/tray icons, installer .ico, PWA icons) from code, so the
 * repository needs no image editor or binary design files. Run: npm run icons
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { encodePng } from '../agent/src/core/png.ts';

const root = path.resolve(import.meta.dirname, '..');

type Rgb = [number, number, number];
type Shape = (x: number, y: number) => boolean;
interface Layer {
  shape: Shape;
  color: (x: number, y: number) => Rgb;
  /** Constant opacity, or opacity per point (for soft highlights). */
  alpha?: number | ((x: number, y: number) => number);
}

const hex = (value: string): Rgb => [
  Number.parseInt(value.slice(1, 3), 16),
  Number.parseInt(value.slice(3, 5), 16),
  Number.parseInt(value.slice(5, 7), 16),
];
const solid = (value: string) => {
  const rgb = hex(value);
  return () => rgb;
};

/** Diagonal gradient (top-left to bottom-right) through several colour stops. */
const diagonal = (stops: [number, string][]) => {
  const parsed = stops.map(([at, value]) => [at, hex(value)] as const);
  return (x: number, y: number): Rgb => {
    const t = Math.min(1, Math.max(0, (x + y) / 2));
    for (let i = 1; i < parsed.length; i++) {
      const [a, ca] = parsed[i - 1]!;
      const [b, cb] = parsed[i]!;
      if (t <= b) {
        const k = (t - a) / (b - a || 1);
        return [0, 1, 2].map((c) => ca[c]! + (cb[c]! - ca[c]!) * k) as Rgb;
      }
    }
    return parsed[parsed.length - 1]![1];
  };
};

const roundedRect =
  (x0: number, y0: number, x1: number, y1: number, r: number): Shape =>
  (x, y) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = Math.min(Math.max(x, x0 + r), x1 - r);
    const cy = Math.min(Math.max(y, y0 + r), y1 - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
const circle =
  (cx: number, cy: number, r: number): Shape =>
  (x, y) =>
    (x - cx) ** 2 + (y - cy) ** 2 <= r * r;

/** The power symbol: an open ring plus a vertical bar, in a unit box scaled to `box`. */
function powerGlyph(box: { x: number; y: number; size: number }, stroke: number): Shape {
  const cx = box.x + box.size * 0.5;
  const cy = box.y + box.size * 0.56;
  const outer = box.size * 0.36;
  const inner = outer - box.size * stroke;
  const gap = (40 * Math.PI) / 180;
  const half = (box.size * stroke) / 2;
  const barTop = box.y + box.size * 0.12;
  const barBottom = box.y + box.size * 0.52;
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const distance = Math.hypot(dx, dy);
    const angleFromTop = Math.abs(Math.atan2(dx, -dy));
    const onRing = distance <= outer && distance >= inner && angleFromTop >= gap;
    // ring ends are rounded
    const endAngle = gap;
    const mid = (outer + inner) / 2;
    const ends = [-1, 1].some((side) => {
      const ex = cx + side * mid * Math.sin(endAngle);
      const ey = cy - mid * Math.cos(endAngle);
      return (x - ex) ** 2 + (y - ey) ** 2 <= half * half;
    });
    const by = Math.min(Math.max(y, barTop), barBottom);
    const onBar = (x - cx) ** 2 + (y - by) ** 2 <= half * half;
    return onRing || ends || onBar;
  };
}

function render(size: number, layers: Layer[]): Buffer {
  const samples = 4;
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples) / size;
          const y = (py + (sy + 0.5) / samples) / size;
          let cr = 0;
          let cg = 0;
          let cb = 0;
          let ca = 0;
          for (const layer of layers) {
            if (!layer.shape(x, y)) continue;
            const [lr, lg, lb] = layer.color(x, y);
            const la = typeof layer.alpha === 'function' ? layer.alpha(x, y) : (layer.alpha ?? 1);
            cr = lr * la + cr * (1 - la);
            cg = lg * la + cg * (1 - la);
            cb = lb * la + cb * (1 - la);
            ca = la + ca * (1 - la);
          }
          r += cr;
          g += cg;
          b += cb;
          a += ca;
        }
      }
      const n = samples * samples;
      const i = (py * size + px) * 4;
      const alpha = a / n;
      rgba[i] = alpha > 0 ? Math.round(r / n / alpha) : 0;
      rgba[i + 1] = alpha > 0 ? Math.round(g / n / alpha) : 0;
      rgba[i + 2] = alpha > 0 ? Math.round(b / n / alpha) : 0;
      rgba[i + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

// The brand gradient (same stops as the apps' --gradient: electric blue to violet).
const BRAND = diagonal([
  [0, '#2563eb'],
  [0.55, '#5a4bff'],
  [1, '#8b3dff'],
]);
const BRAND_SVG_STOPS = [
  ['0', '#2563eb'],
  ['0.55', '#5a4bff'],
  ['1', '#8b3dff'],
] as const;

/** Soft white highlight in the top-left corner. */
const shine = (x: number, y: number) => Math.max(0, 0.32 * (1 - Math.hypot(x - 0.28, y - 0.12) / 0.75));

function appIcon(size: number, options: { maskable?: boolean } = {}): Buffer {
  const tile = options.maskable ? () => true : roundedRect(0.02, 0.02, 0.98, 0.98, 0.24);
  // Maskable icons must keep content inside the central 80% "safe zone".
  const box = options.maskable ? { x: 0.25, y: 0.25, size: 0.5 } : { x: 0.18, y: 0.17, size: 0.64 };
  return render(size, [
    { shape: tile, color: BRAND },
    { shape: tile, color: solid('#ffffff'), alpha: shine },
    { shape: powerGlyph(box, 0.13), color: solid('#ffffff') },
  ]);
}

/** "Browser tabs can be viewed from the phone": an eye-like marker in the top-right corner. */
function tabsMarker(): Layer[] {
  return [
    { shape: circle(0.76, 0.24, 0.26), color: solid('#05060b') },
    { shape: circle(0.76, 0.24, 0.19), color: solid('#ffffff') },
    { shape: circle(0.76, 0.24, 0.09), color: solid('#05060b') },
  ];
}

function trayIcon(size: number, badge: string | null, options: { tabs?: boolean } = {}): Buffer {
  const tile = roundedRect(0.02, 0.02, 0.98, 0.98, 0.26);
  const layers: Layer[] = [
    { shape: tile, color: BRAND },
    { shape: powerGlyph({ x: 0.1, y: 0.08, size: 0.8 }, 0.17), color: solid('#ffffff') },
  ];
  if (badge) {
    layers.push({ shape: circle(0.76, 0.76, 0.26), color: solid('#05060b') });
    layers.push({ shape: circle(0.76, 0.76, 0.18), color: solid(badge) });
  }
  if (options.tabs) layers.push(...tabsMarker());
  return render(size, layers);
}

/** macOS menu bar "template" image: black glyph on transparent (the OS recolours it). */
function trayTemplate(size: number, options: { tabs?: boolean } = {}): Buffer {
  const layers: Layer[] = [{ shape: powerGlyph({ x: 0.05, y: 0.04, size: 0.9 }, 0.15), color: solid('#000000') }];
  if (options.tabs) layers.push({ shape: circle(0.82, 0.18, 0.16), color: solid('#000000') });
  return render(size, layers);
}

/** Windows .ico containing PNG images (supported since Windows Vista). */
function ico(images: { size: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries: Buffer[] = [];
  let offset = 6 + 16 * images.length;
  for (const image of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(image.size >= 256 ? 0 : image.size, 0);
    entry.writeUInt8(image.size >= 256 ? 0 : image.size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(image.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += image.png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

function write(relative: string, data: Buffer | string): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log(`wrote ${relative}`);
}

// ----- agent ---------------------------------------------------------------------
write('agent/build/icon.png', appIcon(512));
write('agent/build/icon.ico', ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: appIcon(size) }))));
write('agent/assets/icon.png', appIcon(256));
const badges = { online: '#34e0a5', offline: '#94a3b8', paused: '#ffc164' } as const;
for (const [name, color] of Object.entries(badges)) {
  write(`agent/assets/tray/tray-${name}.png`, trayIcon(16, color));
  write(`agent/assets/tray/tray-${name}@2x.png`, trayIcon(32, color));
  // While browser tabs can be viewed from the phone.
  write(`agent/assets/tray/tray-${name}-tabs.png`, trayIcon(16, color, { tabs: true }));
  write(`agent/assets/tray/tray-${name}-tabs@2x.png`, trayIcon(32, color, { tabs: true }));
}
write('agent/assets/tray/trayTemplate.png', trayTemplate(16));
write('agent/assets/tray/trayTemplate@2x.png', trayTemplate(32));
write('agent/assets/tray/trayTemplate-tabs.png', trayTemplate(16, { tabs: true }));
write('agent/assets/tray/trayTemplate-tabs@2x.png', trayTemplate(32, { tabs: true }));

// ----- phone web app (PWA) -----------------------------------------------------------
write('web/public/icons/icon-192.png', appIcon(192));
write('web/public/icons/icon-512.png', appIcon(512));
write('web/public/icons/maskable-512.png', appIcon(512, { maskable: true }));
write('web/public/icons/apple-touch-icon.png', appIcon(180, { maskable: true }));
write(
  'web/public/favicon.svg',
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">${BRAND_SVG_STOPS.map(([at, color]) => `<stop offset="${at}" stop-color="${color}"/>`).join('')}</linearGradient>
    <radialGradient id="s" cx="0.3" cy="0.15" r="0.9"><stop offset="0" stop-color="#fff" stop-opacity="0.35"/><stop offset="0.6" stop-color="#fff" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="64" height="64" rx="18" fill="url(#g)"/>
  <rect width="64" height="64" rx="18" fill="url(#s)"/>
  <path d="M32 15v15M21.4 21.6a15 15 0 1 0 21.2 0" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/>
</svg>
`,
);
