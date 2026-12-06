#!/usr/bin/env node

const path = require("node:path");
const sharp = require("sharp");

const ROOT = path.resolve(__dirname, "..");
const MEDIA_DIR = path.join(ROOT, "dist", "media");
const SCRIPTS_DIR = path.join(ROOT, "scripts");

// ボーダーなし均等グリッド配置の新ソース
const SOURCE_SIMPLE = path.join(SCRIPTS_DIR, "Gemini_Generated_Image_j0qvdaj0qvdaj0qv.png");

const BASE_NAMES = [
  "menu-body",
  "menu-itchy",
  "menu-hurt",
  "menu-bloated-stomach",
  "menu-toilet",
  "menu-request",
  "menu-suction",
  "menu-change-position",
  "menu-massage",
  "menu-hot-cold",
  "menu-refresh",
  "menu-talk",
  "menu-book",
  "menu-music",
  "menu-dvd",
  "menu-conversation",
  "menu-thank-you",
  "menu-continue-talking",
  "menu-change-topic",
  "menu-rest-little",
];

function isBackgroundLike(r, g, b, a) {
  if (a < 8) return true;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const sat = max - min;
  const bright = (r + g + b) / 3;
  return bright >= 212 && sat <= 42;
}

function applyEdgeConnectedTransparency(raw, width, height, strictWhiteOnly = false) {
  const mask = new Uint8Array(width * height);
  const queue = [];

  function idx(x, y) {
    return (y * width + x) * 4;
  }

  function pushIfBackground(x, y) {
    const mi = y * width + x;
    if (mask[mi]) return;
    const i = idx(x, y);
    const r = raw[i], g = raw[i + 1], b = raw[i + 2], a = raw[i + 3];
    // strictWhiteOnly: ほぼ純白のみ背景と判定し、薄いグレーの枠線を保持する
    const isBg = strictWhiteOnly
      ? (a < 8 || (r >= 248 && g >= 248 && b >= 248))
      : isBackgroundLike(r, g, b, a);
    if (!isBg) return;
    mask[mi] = 1;
    queue.push([x, y]);
  }

  for (let x = 0; x < width; x++) {
    pushIfBackground(x, 0);
    pushIfBackground(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    pushIfBackground(0, y);
    pushIfBackground(width - 1, y);
  }

  while (queue.length > 0) {
    const [x, y] = queue.pop();
    const neighbors = [
      [x - 1, y],
      [x + 1, y],
      [x, y - 1],
      [x, y + 1],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      pushIfBackground(nx, ny);
    }
  }

  const out = Buffer.from(raw);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const mi = y * width + x;
      if (!mask[mi]) continue;

      let nearForeground = false;
      const neighbors = [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ];
      for (const [nx, ny] of neighbors) {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const nmi = ny * width + nx;
        if (!mask[nmi]) {
          nearForeground = true;
          break;
        }
      }

      const i = (y * width + x) * 4;
      out[i + 3] = nearForeground ? 28 : 0;
    }
  }

  return out;
}

function trimTopSparseRows(raw, width, height) {
  const maxTrim = Math.min(48, Math.floor(height * 0.18));
  const minInk = Math.max(12, Math.floor(width * 0.04));

  let top = 0;
  while (top < maxTrim) {
    let ink = 0;
    for (let x = 0; x < width; x++) {
      const i = (top * width + x) * 4;
      if (raw[i + 3] > 120) ink++;
    }
    if (ink >= minInk) break;
    top++;
  }

  if (top <= 0) {
    return { data: raw, width, height };
  }

  const newHeight = height - top;
  const out = Buffer.alloc(width * newHeight * 4);
  const rowBytes = width * 4;
  for (let y = 0; y < newHeight; y++) {
    const srcStart = (y + top) * rowBytes;
    const dstStart = y * rowBytes;
    raw.copy(out, dstStart, srcStart, srcStart + rowBytes);
  }

  return { data: out, width, height: newHeight };
}

// ボーダーなしの均等グリッド画像用: 列×行のバンドを検出して切り出す
function detectGridBands(raw, width, height, rows = 4, cols = 5) {
  const rowInk = new Array(height).fill(0);
  const colInk = new Array(width).fill(0);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = raw[i], g = raw[i + 1], b = raw[i + 2], a = raw[i + 3];
      if (a >= 8 && !(r > 245 && g > 245 && b > 245)) { rowInk[y]++; colInk[x]++; }
    }

  // 一定幅以上のバンドのみ有効とすることで細い区切り線アーティファクトを除外する
  function findBands(ink, crossLen, minFrac, minWidth) {
    const thr = crossLen * minFrac;
    const bands = [];
    let inBand = false, start = 0;
    for (let i = 0; i < ink.length; i++) {
      if (!inBand && ink[i] >= thr) { inBand = true; start = i; }
      else if (inBand && ink[i] < thr) {
        if (i - 1 - start >= minWidth) bands.push({ start, end: i - 1 });
        inBand = false;
      }
    }
    if (inBand) bands.push({ start, end: ink.length - 1 });
    return bands;
  }

  const rowBands = findBands(rowInk, width, 0.02, 100);
  const colBands = findBands(colInk, height, 0.02, 100);

  if (rowBands.length !== rows) throw new Error(`Expected ${rows} row bands, got ${rowBands.length}`);
  if (colBands.length !== cols) throw new Error(`Expected ${cols} col bands, got ${colBands.length}`);

  return { rowBands, colBands };
}

async function cropAndSaveSetGrid(sourcePath, suffix) {
  const src = sharp(sourcePath);
  const { width, height } = await src.metadata();
  if (!width || !height) throw new Error(`Invalid image metadata: ${sourcePath}`);

  const raw = await src.ensureAlpha().raw().toBuffer();
  const { rowBands, colBands } = detectGridBands(raw, width, height);

  const COLS = 5;
  const extend = 2; // バンド境界の外側へ少し広げて枠線の欠けを防ぐ

  const written = [];
  for (let i = 0; i < BASE_NAMES.length; i++) {
    const row = Math.floor(i / COLS);
    const col = i % COLS;
    const rb = rowBands[row];
    const cb = colBands[col];

    const left   = Math.max(0, cb.start - extend);
    const top    = Math.max(0, rb.start - extend);
    const right  = Math.min(width,  cb.end + 1 + extend);
    const bottom = Math.min(height, rb.end + 1 + extend);
    const w = right - left;
    const h = bottom - top;

    const tileRaw = await src
      .clone()
      .extract({ left, top, width: w, height: h })
      .ensureAlpha()
      .raw()
      .toBuffer();

    // 枠線の薄いグレーを消さないよう純白のみ背景と判定する厳密モード
    const alphaApplied = applyEdgeConnectedTransparency(tileRaw, w, h, true);
    const trimmed = trimTopSparseRows(alphaApplied, w, h);

    const base = BASE_NAMES[i];
    const fileName = suffix ? `${base}-${suffix}.png` : `${base}.png`;
    const outPath = path.join(MEDIA_DIR, fileName);

    await sharp(trimmed.data, { raw: { width: trimmed.width, height: trimmed.height, channels: 4 } })
      .png()
      .toFile(outPath);

    written.push(fileName);
  }

  return written;
}

async function main() {
  const created = [];

  const setSimple = await cropAndSaveSetGrid(SOURCE_SIMPLE, "");
  created.push(...setSimple);

  console.log(`Created ${created.length} files:`);
  for (const name of created) {
    console.log(`- ${name}`);
  }
}

module.exports = { applyEdgeConnectedTransparency, trimTopSparseRows, detectGridBands };

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
