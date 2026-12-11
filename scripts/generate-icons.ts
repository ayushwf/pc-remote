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
  alpha?: number;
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
const vertical = (top: string, bottom: string) => {
  const a = hex(top);
  const b = hex(bottom);
  return (_x: number, y: number): Rgb => [0, 1, 2].map((i) => a[i]! + (b[i]! - a[i]!) * y) as Rgb;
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
            const la = layer.alpha ?? 1;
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

const BLUE_TOP = '#3b82f6';
const BLUE_BOTTOM = '#1d4ed8';

function appIcon(size: number, options: { maskable?: boolean } = {}): Buffer {
  const background: Layer = options.maskable
    ? { shape: () => true, color: vertical(BLUE_TOP, BLUE_BOTTOM) }
    : { shape: roundedRect(0.02, 0.02, 0.98, 0.98, 0.22), color: vertical(BLUE_TOP, BLUE_BOTTOM) };
  // Maskable icons must keep content inside the central 80% "safe zone".
  const box = options.maskable ? { x: 0.25, y: 0.25, size: 0.5 } : { x: 0.18, y: 0.17, size: 0.64 };
  return render(size, [background, { shape: powerGlyph(box, 0.13), color: solid('#ffffff') }]);
}

function trayIcon(size: number, badge: string | null): Buffer {
  const layers: Layer[] = [
    { shape: roundedRect(0.02, 0.02, 0.98, 0.98, 0.24), color: vertical(BLUE_TOP, BLUE_BOTTOM) },
    { shape: powerGlyph({ x: 0.1, y: 0.08, size: 0.8 }, 0.17), color: solid('#ffffff') },
  ];
  if (badge) {
    layers.push({ shape: circle(0.76, 0.76, 0.25), color: solid('#0b1220') });
    layers.push({ shape: circle(0.76, 0.76, 0.18), color: solid(badge) });
  }
  return render(size, layers);
}

/** macOS menu bar "template" image: black glyph on transparent (the OS recolours it). */
function trayTemplate(size: number): Buffer {
  return render(size, [{ shape: powerGlyph({ x: 0.05, y: 0.04, size: 0.9 }, 0.15), color: solid('#000000') }]);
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
const badges = { online: '#22c55e', offline: '#94a3b8', paused: '#f59e0b' } as const;
for (const [name, color] of Object.entries(badges)) {
  write(`agent/assets/tray/tray-${name}.png`, trayIcon(16, color));
  write(`agent/assets/tray/tray-${name}@2x.png`, trayIcon(32, color));
}
write('agent/assets/tray/trayTemplate.png', trayTemplate(16));
write('agent/assets/tray/trayTemplate@2x.png', trayTemplate(32));

// ----- phone web app (PWA) -----------------------------------------------------------
write('web/public/icons/icon-192.png', appIcon(192));
write('web/public/icons/icon-512.png', appIcon(512));
write('web/public/icons/maskable-512.png', appIcon(512, { maskable: true }));
write('web/public/icons/apple-touch-icon.png', appIcon(180, { maskable: true }));
write(
  'web/public/favicon.svg',
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BLUE_TOP}"/><stop offset="1" stop-color="${BLUE_BOTTOM}"/></linearGradient></defs>
  <rect x="1" y="1" width="62" height="62" rx="14" fill="url(#g)"/>
  <path d="M22.8 24.3 A14.8 14.8 0 1 0 41.2 24.3" fill="none" stroke="#fff" stroke-width="5.4" stroke-linecap="round"/>
  <line x1="32" y1="15" x2="32" y2="32" stroke="#fff" stroke-width="5.4" stroke-linecap="round"/>
</svg>
`,
);
