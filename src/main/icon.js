'use strict';
// 画像ファイルを使わずにアプリアイコンを描画する（ファインダー枠＋中央の点）
// iconPixels は Electron なしでも動く（scripts/make-icon.js で .ico を作るのに使う）
const { nativeImage } = require('electron');

/** BGRA のピクセル列を返す */
function iconPixels(size, { recording = false } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const bg = recording ? [0x3b, 0x3b, 0xe5] : [0xd9, 0x5b, 0x6c]; // BGR: 赤 / インディゴ系
  const r = size * 0.22; // 角丸半径
  const setPx = (x, y, b, g, rr, a) => {
    const i = (y * size + x) * 4;
    buf[i] = b; buf[i + 1] = g; buf[i + 2] = rr; buf[i + 3] = a;
  };
  const inRounded = (x, y) => {
    const cx = Math.min(Math.max(x, r), size - r), cy = Math.min(Math.max(y, r), size - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  const t = Math.max(1, Math.round(size * 0.07)); // 線の太さ
  const m = Math.round(size * 0.2); // 余白
  const L = Math.round(size * 0.2); // コーナー長
  const isCorner = (x, y) => {
    const xs = [m, size - m - 1], ys = [m, size - m - 1];
    for (const cx of xs) for (const cy of ys) {
      const dx = cx === m ? x - m : (size - m - 1) - x;
      const dy = cy === m ? y - m : (size - m - 1) - y;
      if (dx >= 0 && dy >= 0 && ((dx < t && dy < L) || (dy < t && dx < L))) return true;
    }
    return false;
  };
  const c = size / 2, dot = size * 0.11;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;
      if (!inRounded(px, py)) { setPx(x, y, 0, 0, 0, 0); continue; }
      if (isCorner(x, y) || (px - c) ** 2 + (py - c) ** 2 <= dot * dot) setPx(x, y, 255, 255, 255, 255);
      else setPx(x, y, bg[0], bg[1], bg[2], 255);
    }
  }
  return buf;
}

function drawIcon(size, opts) {
  return nativeImage.createFromBitmap(iconPixels(size, opts), { width: size, height: size });
}

function appIcon() {
  const img = drawIcon(256);
  return img;
}

function trayIcon(recording = false) {
  return drawIcon(32, { recording });
}

module.exports = { iconPixels, drawIcon, appIcon, trayIcon };
