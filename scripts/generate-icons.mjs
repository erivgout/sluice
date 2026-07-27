#!/usr/bin/env node
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Generates the extension's toolbar icons as PNGs, with no image dependencies.
 *
 * The glyph is defined analytically and supersampled 4x, so the same source
 * produces a clean 16px icon and a clean 128px one. Run `pnpm icons` after
 * changing the shape; the PNGs are committed so a fresh clone can build without
 * running this.
 *
 * Output: extension/public/icon/{16,32,48,96,128}.png
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'public', 'icon');
const SIZES = [16, 32, 48, 96, 128];
const SUPERSAMPLE = 4;

const BACKDROP = [0x14, 0xb2, 0xcd, 0xff];
const GLYPH = [0xff, 0xff, 0xff, 0xff];

/** Signed distance to a rounded rectangle centred on (cx, cy). Negative = inside. */
function sdRoundRect(x, y, cx, cy, halfW, halfH, radius) {
  const qx = Math.abs(x - cx) - (halfW - radius);
  const qy = Math.abs(y - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  return outside + Math.min(Math.max(qx, qy), 0) - radius;
}

/** Signed distance to a downward-pointing isoceles triangle. */
function sdTriangleDown(x, y, cx, top, bottom, halfW) {
  if (y < top || y > bottom) {
    return Math.min(Math.abs(y - top), Math.abs(y - bottom)) + 1;
  }
  const t = (y - top) / (bottom - top);
  const w = halfW * (1 - t);
  return Math.abs(x - cx) - w;
}

/**
 * The mark: a rounded-square backdrop with a download arrow dropping into a
 * catch basin. Coordinates are normalised to the unit square.
 */
function shadeUnit(x, y) {
  const inBackdrop = sdRoundRect(x, y, 0.5, 0.5, 0.5, 0.5, 0.22) <= 0;
  if (!inBackdrop) return null;

  const inStem = sdRoundRect(x, y, 0.5, 0.35, 0.075, 0.18, 0.05) <= 0;
  const inHead = sdTriangleDown(x, y, 0.5, 0.5, 0.72, 0.24) <= 0;
  const inBasin = sdRoundRect(x, y, 0.5, 0.82, 0.29, 0.045, 0.045) <= 0;

  return inStem || inHead || inBasin ? GLYPH : BACKDROP;
}

/** Renders one size with box-filtered supersampling; returns RGBA bytes. */
function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const step = 1 / (size * SUPERSAMPLE);

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const x = (col * SUPERSAMPLE + sx + 0.5) * step;
          const y = (row * SUPERSAMPLE + sy + 0.5) * step;
          const sample = shadeUnit(x, y);
          if (!sample) continue;
          // Premultiply so partially covered edge pixels blend correctly.
          r += sample[0];
          g += sample[1];
          b += sample[2];
          a += sample[3];
        }
      }

      const samples = SUPERSAMPLE * SUPERSAMPLE;
      const coverage = a / (samples * 255);
      const i = (row * size + col) * 4;
      if (coverage > 0) {
        // r/g/b were accumulated over covered samples only; normalise by those.
        const covered = a / 255;
        px[i] = Math.round(r / covered);
        px[i + 1] = Math.round(g / covered);
        px[i + 2] = Math.round(b / covered);
        px[i + 3] = Math.round(coverage * 255);
      }
    }
  }

  return px;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  // 10..12 = compression, filter, interlace — all 0.

  // Filter type 0 (None) per scanline. The shapes are flat colour, so the
  // filter choice barely matters and None keeps this readable.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) {
    const src = row * size * 4;
    const dst = row * (size * 4 + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, src, src + size * 4);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = join(OUT_DIR, `${size}.png`);
  writeFileSync(file, encodePng(size, render(size)));
  console.log(`wrote ${file}`);
}
