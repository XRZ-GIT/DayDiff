/**
 * A5：生成主屏图标需要的 PNG（192 / 512 / 180 apple-touch）。
 * 手写编码器（zlib deflate ＋ CRC32）是为了不引入任何图形依赖——首包预算与 0 依赖是硬约束。
 * 图形就是产品本身：左「＋」是计划，右「✓」是做掉，中间那条浅色竖线是「对得上没」。
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PAPER = [0xFA, 0xF9, 0xF7];
const PLAN = [0x2F, 0x6F, 0xEB];
const DONE = [0x4F, 0x8A, 0x5B];
const DIV = [0xD8, 0xD3, 0xCA];

const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

function png(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  let o = 0;
  for (let y = 0; y < size; y += 1) {
    raw[o++] = 0;                                     // filter: none
    for (let x = 0; x < size; x += 1) {
      const u = x / size, v = y / size;
      let c = PAPER;
      if (Math.abs(u - 0.5) < 0.008 && v > 0.2 && v < 0.8) c = DIV;
      if (inPlus(u, v)) c = PLAN;
      if (inCheck(u, v)) c = DONE;
      raw[o++] = c[0]; raw[o++] = c[1]; raw[o++] = c[2]; raw[o++] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;                            // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inRect = (u, v, cx, cy, w, h) => Math.abs(u - cx) <= w / 2 && Math.abs(v - cy) <= h / 2;
const inPlus = (u, v) => inRect(u, v, 0.30, 0.50, 0.34, 0.095) || inRect(u, v, 0.30, 0.50, 0.095, 0.34);

const seg = (u, v, a, b, t) => distSeg(u, v, a, b) <= t;
const inCheck = (u, v) => seg(u, v, [0.56, 0.55], [0.66, 0.65], 0.055) || seg(u, v, [0.66, 0.65], [0.81, 0.38], 0.055);

function distSeg(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const targets = [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]];
for (const [name, size] of targets) {
  const buf = png(size);
  writeFileSync(join(OUT, name), buf);
  const sig = buf.readUInt32BE(16) === size ? '尺寸头 OK' : '尺寸头错';
  console.log(name, size + 'x' + size, buf.length.toLocaleString() + ' 字节', sig);
}
