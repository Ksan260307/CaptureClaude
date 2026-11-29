'use strict';
// クリップボードの画像読み書き。
// Electron 45 の新しい clipboard API（ClipboardItem）は Windows で画像を書き込めないため、
// Windows では .NET の System.Windows.Forms.Clipboard を PowerShell 経由で使う。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { clipboard, ClipboardItem, nativeImage } = require('electron');

function powershell(script, env) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      env: { ...process.env, ...env }, windowsHide: true, timeout: 20000,
    }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim())));
  });
}

function tmpFile() { return path.join(os.tmpdir(), `capture-claude-clip-${process.pid}-${Date.now()}.png`); }

/** NativeImage をクリップボードへ */
async function writeImage(img) {
  if (!img || img.isEmpty()) throw new Error('画像が空です');
  if (process.platform !== 'win32') {
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
    return;
  }
  const file = tmpFile();
  fs.writeFileSync(file, img.toPNG());
  try {
    await powershell('Add-Type -AssemblyName System.Windows.Forms, System.Drawing; '
      + '$i = [System.Drawing.Image]::FromFile($env:CC_CLIP_FILE); [System.Windows.Forms.Clipboard]::SetImage($i); $i.Dispose()', { CC_CLIP_FILE: file });
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

/** クリップボードの画像を NativeImage で返す（なければ null） */
async function readImage() {
  if (process.platform !== 'win32') {
    for (const item of await clipboard.read()) {
      const type = item.types.find(t => t.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      return nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
    }
    return null;
  }
  const file = tmpFile();
  try {
    await powershell('Add-Type -AssemblyName System.Windows.Forms, System.Drawing; '
      + '$i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save($env:CC_CLIP_FILE, [System.Drawing.Imaging.ImageFormat]::Png); $i.Dispose() }', { CC_CLIP_FILE: file });
    if (!fs.existsSync(file)) return null;
    const img = nativeImage.createFromPath(file);
    return img.isEmpty() ? null : img;
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

async function writeText(text) { await clipboard.writeText(String(text)); }

module.exports = { writeImage, readImage, writeText };
