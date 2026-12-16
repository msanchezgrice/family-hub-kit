#!/usr/bin/env node
// Generates the generic house icon set in app/public/icons/ with no dependencies (node:zlib PNG encoder).
// Usage: node scripts/make-icons.mjs [--color "#3F7A63"] [--bg "#F4F2ED"]
// Swap in your own artwork any time: keep the same file names and sizes.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const FG = opt('--color', '#3F7A63'), BG = opt('--bg', '#F4F2ED');
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public', 'icons');
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// House shape in unit coordinates (0..1), scaled by `inset` so maskable icons keep a safe zone.
function inHouse(u, v) {
  const roof = v >= 0.18 && v <= 0.5 && Math.abs(u - 0.5) <= (v - 0.18) / 0.32 * 0.36;
  const body = u >= 0.24 && u <= 0.76 && v >= 0.48 && v <= 0.84;
  const door = u >= 0.44 && u <= 0.56 && v >= 0.64 && v <= 0.84;
  return (roof || body) && !door;
}
function icon(size, { inset = 0, rounded = true } = {}) {
  const fg = hex(FG), bg = hex(BG), ss = 4; // 4x4 supersampling for smooth edges
  const radius = rounded ? size * 0.22 : 0;
  return png(size, (x, y) => {
    let hits = 0, inBg = 0;
    for (let i = 0; i < ss; i++) for (let j = 0; j < ss; j++) {
      const px = x + (i + 0.5) / ss, py = y + (j + 0.5) / ss;
      const dx = Math.max(radius - px, 0, px - (size - radius)), dy = Math.max(radius - py, 0, py - (size - radius));
      if (radius && dx * dx + dy * dy > radius * radius) continue;
      inBg++;
      const u = (px / size - inset) / (1 - 2 * inset), v = (py / size - inset) / (1 - 2 * inset);
      if (inHouse(u, v)) hits++;
    }
    const n = ss * ss, t = inBg ? hits / inBg : 0;
    const c = [0, 1, 2].map((k) => Math.round(bg[k] * (1 - t) + fg[k] * t));
    return [...c, Math.round(255 * inBg / n)];
  });
}

mkdirSync(OUT, { recursive: true });
const files = {
  'favicon-32.png': icon(32), 'icon-192.png': icon(192), 'icon-512.png': icon(512), 'apple-touch-icon.png': icon(180, { rounded: false }),
  'maskable-192.png': icon(192, { inset: 0.1, rounded: false }), 'maskable-512.png': icon(512, { inset: 0.1, rounded: false }),
};
for (const [f, buf] of Object.entries(files)) writeFileSync(path.join(OUT, f), buf);
writeFileSync(path.join(OUT, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="${BG}"/><path fill="${FG}" fill-rule="evenodd" d="M50 18 L86 50 L76 50 L76 84 L24 84 L24 50 L14 50 Z M44 64 L44 84 L56 84 L56 64 Z"/></svg>\n`);
console.log('wrote', Object.keys(files).length + 1, 'icons to app/public/icons');
