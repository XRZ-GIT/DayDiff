/**
 * 从同一组芽叶路径生成 SVG 和 192 / 512 / 180 主屏图标。
 * 四边铺满松绿色，留出 Android 与 PWA 蒙版裁切的空间。
 */
import { deflateSync } from 'node:zlib';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const BACKGROUND = '#245949';
const SPROUT = '#ECF5EE';
const DESIGN_SIZE = 36;
const STROKE = 2;
const PADDING = (DESIGN_SIZE - 24) / 2;
const paths = [
  { start: [7, 20], line: [17, 20] },
  { start: [10, 20], curves: [[15.5, 17.5, 10.8, 13.6, 13, 10]] },
  { start: [9.5, 9.4], curves: [
    [10.6, 10.2, 11.3, 11.6, 11.8, 13.1],
    [9.8, 13.5, 8.3, 13.5, 7, 12.8],
    [5.8, 12.2, 4.7, 10.9, 4, 8.6],
    [6.8, 8.1, 8.4, 8.6, 9.5, 9.4],
  ] },
  { start: [14.1, 6], curves: [
    [13.3, 7.1, 13, 8.5, 13, 10],
    [14.9, 9.9, 16.3, 9.4, 17.3, 8.6],
    [18.3, 7.6, 18.9, 6.3, 19, 4],
    [16.3, 4.1, 15, 5, 14.1, 6],
  ] },
];
const rgb = hex => hex.slice(1).match(/../g).map(pair => parseInt(pair, 16));
const background = rgb(BACKGROUND);
const sprout = rgb(SPROUT);

function rasterSegments() {
  return paths.flatMap(({ start, line, curves }) => {
    if (line) return [[start, line]];
    let prev = start;
    const segments = [];
    for (const [x1, y1, x2, y2, x3, y3] of curves) {
      const [x0, y0] = prev;
      for (let step = 1; step <= 16; step += 1) {
        const t = step / 16, u = 1 - t;
        const point = [
          u ** 3 * x0 + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3,
          u ** 3 * y0 + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3,
        ];
        segments.push([prev, point]);
        prev = point;
      }
    }
    return segments;
  }).map(([a, b]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    return { a, dx, dy, lengthSq: dx * dx + dy * dy };
  });
}
const segments = rasterSegments();

function inSprout(x, y) {
  if (x < 3 || x > 20 || y < 3 || y > 21) return false;
  for (const { a: [ax, ay], dx, dy, lengthSq } of segments) {
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / lengthSq));
    if ((x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= (STROKE / 2) ** 2) return true;
  }
  return false;
}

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

function png(size, cornerRadius = 0) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const scale = DESIGN_SIZE / size;
  const corner = size * cornerRadius;
  let o = 0;
  for (let y = 0; y < size; y += 1) {
    raw[o++] = 0;                                     // filter: none
    for (let x = 0; x < size; x += 1) {
      let coverage = 0;
      let alpha = 0;
      for (const sx of [.25, .75]) for (const sy of [.25, .75]) {
        const dx = Math.max(0, corner - x - sx, x + sx - (size - corner));
        const dy = Math.max(0, corner - y - sy, y + sy - (size - corner));
        if (dx * dx + dy * dy > corner * corner) continue;
        alpha += .25;
        if (inSprout((x + sx) * scale - PADDING, (y + sy) * scale - PADDING)) coverage += .25;
      }
      for (let c = 0; c < 3; c += 1) raw[o++] = Math.round(background[c] + coverage * (sprout[c] - background[c]));
      raw[o++] = Math.round(255 * alpha);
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

const svgPaths = paths.map(({ start, line, curves }) => {
  const commands = line ? 'L' + line.join(' ') : curves.map(curve => 'C' + curve.join(' ')).join(' ');
  return `    <path d="M${start.join(' ')} ${commands}"/>`;
});
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${DESIGN_SIZE}" height="${DESIGN_SIZE}" viewBox="0 0 ${DESIGN_SIZE} ${DESIGN_SIZE}">
  <rect width="${DESIGN_SIZE}" height="${DESIGN_SIZE}" fill="${BACKGROUND}"/>
  <g transform="translate(${PADDING} ${PADDING})" fill="none" stroke="${SPROUT}" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round">
${svgPaths.join('\n')}
  </g>
</svg>
`;
writeFileSync(join(OUT, 'icon.svg'), svg);

const targets = [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]];
for (const [name, size] of targets) {
  const buf = png(size);
  writeFileSync(join(OUT, name), buf);
  const sig = buf.readUInt32BE(16) === size ? '尺寸头 OK' : '尺寸头错';
  console.log(name, size + 'x' + size, buf.length.toLocaleString() + ' 字节', sig);
}

// 可选参数为 Android 工程的 app/src/main/res，生成传统、圆形和自适应图标。
if (process.argv[2]) {
  const res = resolve(process.argv[2]);
  if (!existsSync(join(res, 'values', 'styles.xml'))) throw new Error('需指定 Android 工程的 app/src/main/res 目录');
  const vectorPaths = svgPaths.map(path => path.replace('<path d=', '<path android:pathData=')
    .replace('/>', ` android:strokeColor="${SPROUT}" android:strokeWidth="${STROKE}" android:strokeLineCap="round" android:strokeLineJoin="round"/>`));
  writeFileSync(join(res, 'drawable', 'daydiff_launcher_mark.xml'), `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp" android:height="108dp" android:viewportWidth="${DESIGN_SIZE}" android:viewportHeight="${DESIGN_SIZE}">
  <group android:translateX="${PADDING}" android:translateY="${PADDING}">
${vectorPaths.join('\n')}
  </group>
</vector>
`);
  writeFileSync(join(res, 'values', 'ic_launcher_background.xml'),
    `<resources><color name="ic_launcher_background">${BACKGROUND}</color></resources>\n`);
  for (const api of [26, 33]) {
    const dir = join(res, 'mipmap-anydpi-v' + api);
    mkdirSync(dir, { recursive: true });
    const adaptive = `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@color/ic_launcher_background"/>
  <foreground android:drawable="@drawable/daydiff_launcher_mark"/>${api >= 33 ? '\n  <monochrome android:drawable="@drawable/daydiff_launcher_mark"/>' : ''}
</adaptive-icon>
`;
    for (const name of ['ic_launcher', 'ic_launcher_round']) writeFileSync(join(dir, name + '.xml'), adaptive);
  }
  const densities = { ldpi: 36, mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  for (const [density, size] of Object.entries(densities)) {
    const dir = join(res, 'mipmap-' + density);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ic_launcher.png'), png(size, .21));
    writeFileSync(join(dir, 'ic_launcher_round.png'), png(size, .5));
  }
  console.log('Android launcher icons', res);
}
