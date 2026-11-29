'use strict';
// 画面キャプチャ: スクリーンショット取得、範囲選択オーバーレイ、録画用ウィンドウ群
const path = require('path');
const { BrowserWindow, desktopCapturer, screen, session } = require('electron');

const PRELOAD_OVERLAY = path.join(__dirname, '..', 'preload', 'overlay-preload.js');
const OVERLAY_DIR = path.join(__dirname, '..', 'overlay');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 全ディスプレイのスクリーンショットをネイティブ解像度で取得 */
async function grabScreens() {
  const displays = screen.getAllDisplays();
  let maxW = 0, maxH = 0;
  for (const d of displays) {
    maxW = Math.max(maxW, Math.round(d.bounds.width * d.scaleFactor));
    maxH = Math.max(maxH, Math.round(d.bounds.height * d.scaleFactor));
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: maxW, height: maxH } });
  return displays.map((d, i) => {
    const src = sources.find(s => String(s.display_id) === String(d.id)) || sources[i] || sources[0];
    return { display: d, image: src ? src.thumbnail : null, sourceId: src ? src.id : null };
  }).filter(x => x.image && !x.image.isEmpty());
}

async function findScreenSource(displayId) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const displays = screen.getAllDisplays();
  const idx = displays.findIndex(d => String(d.id) === String(displayId));
  return sources.find(s => String(s.display_id) === String(displayId)) || sources[idx] || sources[0] || null;
}

async function findWindowSource(id) {
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
  return sources.find(s => s.id === id) || null;
}

/** DIP 座標の矩形をスクリーンショット画像の画素座標に変換して切り抜く */
function cropImage(image, display, rect) {
  const size = image.getSize();
  const sx = size.width / display.bounds.width;
  const sy = size.height / display.bounds.height;
  const r = {
    x: Math.max(0, Math.round(rect.x * sx)),
    y: Math.max(0, Math.round(rect.y * sy)),
    width: Math.round(rect.width * sx),
    height: Math.round(rect.height * sy),
  };
  r.width = Math.max(1, Math.min(r.width, size.width - r.x));
  r.height = Math.max(1, Math.min(r.height, size.height - r.y));
  return image.crop(r);
}

class CaptureController {
  constructor({ getMainWindow, store, onImage, onRecordRequest, onStatus }) {
    this.getMainWindow = getMainWindow;
    this.store = store;
    this.onImage = onImage; // (dataUrl, meta) => void
    this.onRecordRequest = onRecordRequest; // (target) => void
    this.onStatus = onStatus || (() => {});
    this.overlays = [];
    this.selecting = null;
    this.borderWin = null;
    this.recorderWin = null;
    this.countdownWin = null;
    this.pendingDisplaySource = null;
    this.wasVisible = false;

    // 録画ウィンドウの getDisplayMedia に、事前に選んだソースをそのまま渡す（ピッカー不要）
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      const src = this.pendingDisplaySource;
      callback(src ? { video: src } : {});
    });
  }

  settings() { return this.store.get(); }

  async hideMain() {
    const win = this.getMainWindow();
    this.wasVisible = !!(win && win.isVisible() && !win.isMinimized());
    if (win && this.wasVisible && this.settings().hideOnCapture) {
      win.hide();
      await sleep(220); // 非表示アニメーション待ち
    }
  }

  restoreMain(focus = true) {
    const win = this.getMainWindow();
    if (!win) return;
    if (!win.isVisible() || win.isMinimized()) { win.show(); }
    if (focus) win.focus();
  }

  async countdown(sec) {
    if (!sec || sec <= 0) return;
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const size = 160;
    const win = new BrowserWindow({
      x: Math.round(d.bounds.x + d.bounds.width / 2 - size / 2), y: Math.round(d.bounds.y + d.bounds.height / 2 - size / 2),
      width: size, height: size, frame: false, transparent: true, resizable: false, movable: false,
      alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: false,
      webPreferences: { preload: PRELOAD_OVERLAY, contextIsolation: true, sandbox: true },
    });
    win.setContentProtection(true);
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    await win.loadFile(path.join(OVERLAY_DIR, 'countdown.html'));
    win.showInactive();
    this.countdownWin = win;
    for (let i = sec; i > 0; i--) {
      if (win.isDestroyed()) break;
      win.webContents.send('countdown', i);
      await sleep(1000);
    }
    if (!win.isDestroyed()) win.destroy();
    this.countdownWin = null;
    await sleep(80);
  }

  /** 範囲選択オーバーレイを開く。mode: image | video | live */
  async selectRegion(mode = 'image') {
    if (this.selecting) return null;
    this.selecting = true;
    try {
      await this.hideMain();
      await this.countdown(mode === 'live' ? 0 : this.settings().captureDelay);
      const shots = await grabScreens();
      if (!shots.length) throw new Error('スクリーンショットを取得できませんでした');
      const result = await this.openOverlays(shots, mode);
      if (!result) { this.restoreMain(); return null; }
      const shot = shots.find(s => String(s.display.id) === String(result.displayId)) || shots[0];
      const region = { displayId: shot.display.id, rect: result.rect, displayBounds: shot.display.bounds };
      this.store.set({ lastRegion: region });
      if (mode === 'image') {
        const img = cropImage(shot.image, shot.display, result.rect);
        this.restoreMain();
        this.onImage(img.toDataURL(), { source: 'region', region });
      } else if (mode === 'video') {
        await this.startRecording({ kind: 'region', display: shot.display, rect: result.rect });
      } else {
        this.restoreMain();
      }
      return region;
    } catch (e) {
      this.restoreMain();
      this.onStatus({ type: 'error', message: 'キャプチャに失敗しました: ' + e.message });
      return null;
    } finally {
      this.selecting = false;
    }
  }

  openOverlays(shots, mode) {
    return new Promise((resolve) => {
      let finished = false;
      const finish = (res) => {
        if (finished) return;
        finished = true;
        for (const w of this.overlays) { if (!w.isDestroyed()) w.destroy(); }
        this.overlays = [];
        this.overlayResolve = null;
        resolve(res);
      };
      this.overlayResolve = finish;
      for (const shot of shots) {
        const b = shot.display.bounds;
        const win = new BrowserWindow({
          x: b.x, y: b.y, width: b.width, height: b.height,
          frame: false, transparent: false, resizable: false, movable: false, minimizable: false, maximizable: false,
          fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false,
          enableLargerThanScreen: true, backgroundColor: '#000000',
          webPreferences: { preload: PRELOAD_OVERLAY, contextIsolation: true, sandbox: true },
        });
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setBounds(b);
        win.__displayId = shot.display.id;
        win.loadFile(path.join(OVERLAY_DIR, 'overlay.html')).then(() => {
          if (win.isDestroyed()) return;
          const bg = shot.image.toJPEG(92);
          win.webContents.send('overlay:init', {
            mode, image: 'data:image/jpeg;base64,' + bg.toString('base64'),
            width: b.width, height: b.height, displayId: shot.display.id,
          });
        });
        win.once('ready-to-show', () => { win.show(); if (shots[0] === shot || shot.display.bounds.x <= screen.getCursorScreenPoint().x) win.focus(); });
        win.on('closed', () => { this.overlays = this.overlays.filter(w => w !== win); });
        this.overlays.push(win);
      }
      // カーソルのあるディスプレイにフォーカス
      setTimeout(() => {
        const p = screen.getCursorScreenPoint();
        const d = screen.getDisplayNearestPoint(p);
        const w = this.overlays.find(o => !o.isDestroyed() && String(o.__displayId) === String(d.id));
        if (w) w.focus();
      }, 250);
    });
  }

  overlayDone(sender, payload) {
    if (!this.overlayResolve) return;
    if (!payload || payload.cancel) { this.overlayResolve(null); return; }
    const win = this.overlays.find(w => !w.isDestroyed() && w.webContents === sender);
    const displayId = win ? win.__displayId : payload.displayId;
    this.overlayResolve({ displayId, rect: payload.rect });
  }

  /** フルスクリーン（カーソルのあるディスプレイ） */
  async captureFull(mode = 'image') {
    if (mode === 'live') {
      const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const region = { displayId: d.id, rect: { x: 0, y: 0, width: d.bounds.width, height: d.bounds.height }, displayBounds: d.bounds };
      this.store.set({ lastRegion: region });
      return region;
    }
    try {
      await this.hideMain();
      await this.countdown(this.settings().captureDelay);
      const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const rect = { x: 0, y: 0, width: d.bounds.width, height: d.bounds.height };
      this.store.set({ lastRegion: { displayId: d.id, rect, displayBounds: d.bounds } });
      if (mode === 'video') { await this.startRecording({ kind: 'region', display: d, rect }); return; }
      const shots = await grabScreens();
      const shot = shots.find(s => String(s.display.id) === String(d.id)) || shots[0];
      this.restoreMain();
      this.onImage(shot.image.toDataURL(), { source: 'fullscreen' });
    } catch (e) {
      this.restoreMain();
      this.onStatus({ type: 'error', message: '全画面キャプチャに失敗しました: ' + e.message });
    }
  }

  /** 前回と同じ範囲 */
  async captureRepeat(mode = 'image') {
    const last = this.settings().lastRegion;
    if (!last) { return this.selectRegion(mode); }
    const d = screen.getAllDisplays().find(x => String(x.id) === String(last.displayId));
    if (!d) { return this.selectRegion(mode); }
    if (mode === 'live') return last;
    try {
      await this.hideMain();
      await this.countdown(this.settings().captureDelay);
      if (mode === 'video') { await this.startRecording({ kind: 'region', display: d, rect: last.rect }); return; }
      const dataUrl = await this.grabRegion(last);
      this.restoreMain();
      this.onImage(dataUrl, { source: 'repeat', region: last });
    } catch (e) {
      this.restoreMain();
      this.onStatus({ type: 'error', message: 'キャプチャに失敗しました: ' + e.message });
    }
  }

  /** 指定範囲を静止画で取得（ライブ監視でも使用） */
  async grabRegion(region) {
    const shots = await grabScreens();
    const shot = shots.find(s => String(s.display.id) === String(region.displayId)) || shots[0];
    if (!shot) throw new Error('ディスプレイが見つかりません');
    return cropImage(shot.image, shot.display, region.rect).toDataURL();
  }

  /** ウィンドウ一覧（サムネイル付き） */
  async listWindows() {
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 320, height: 200 }, fetchWindowIcons: true });
    const mainWin = this.getMainWindow();
    const selfId = mainWin ? mainWin.getMediaSourceId() : '';
    return sources
      .filter(s => s.id !== selfId && s.name && !/^Capture Claude/.test(s.name))
      .map(s => ({ id: s.id, name: s.name, thumb: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(), icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
  }

  async captureWindow(sourceId, mode = 'image') {
    try {
      if (mode === 'video') {
        await this.hideMain();
        await this.countdown(this.settings().captureDelay);
        await this.startRecording({ kind: 'window', sourceId });
        return;
      }
      await this.hideMain();
      await this.countdown(this.settings().captureDelay);
      const displays = screen.getAllDisplays();
      let maxW = 0, maxH = 0;
      for (const d of displays) { maxW = Math.max(maxW, d.bounds.width * d.scaleFactor); maxH = Math.max(maxH, d.bounds.height * d.scaleFactor); }
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: Math.round(maxW), height: Math.round(maxH) } });
      const src = sources.find(s => s.id === sourceId);
      this.restoreMain();
      if (!src || src.thumbnail.isEmpty()) throw new Error('ウィンドウが見つかりません（最小化されている可能性があります）');
      this.onImage(src.thumbnail.toDataURL(), { source: 'window', name: src.name });
    } catch (e) {
      this.restoreMain();
      this.onStatus({ type: 'error', message: 'ウィンドウキャプチャに失敗しました: ' + e.message });
    }
  }

  // ---------------- 録画 ----------------
  async startRecording(target) {
    if (this.recorderWin) { this.onStatus({ type: 'error', message: 'すでに録画中です' }); return; }
    let source, crop = null, anchor;
    if (target.kind === 'window') {
      source = await findWindowSource(target.sourceId);
      anchor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    } else {
      source = await findScreenSource(target.display.id);
      crop = { rect: target.rect, displayWidth: target.display.bounds.width, displayHeight: target.display.bounds.height };
      const b = target.display.bounds;
      const abs = { x: b.x + target.rect.x, y: b.y + target.rect.y, width: target.rect.width, height: target.rect.height };
      this.showBorder(abs, b);
      anchor = { ...abs, display: target.display };
    }
    if (!source) { this.hideBorder(); this.onStatus({ type: 'error', message: '録画ソースが見つかりません' }); this.restoreMain(); return; }
    this.pendingDisplaySource = source;
    await this.openRecorder(anchor, { sourceId: source.id, crop, settings: this.settings() });
  }

  showBorder(abs, displayBounds) {
    this.hideBorder();
    const pad = 3;
    const x = Math.max(displayBounds.x, abs.x - pad), y = Math.max(displayBounds.y, abs.y - pad);
    const r = Math.min(displayBounds.x + displayBounds.width, abs.x + abs.width + pad);
    const btm = Math.min(displayBounds.y + displayBounds.height, abs.y + abs.height + pad);
    const win = new BrowserWindow({
      x, y, width: r - x, height: btm - y, frame: false, transparent: true, resizable: false, movable: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false, enableLargerThanScreen: true,
      webPreferences: { contextIsolation: true, sandbox: true },
    });
    win.setContentProtection(true); // 枠自体は録画に映らない
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds({ x, y, width: r - x, height: btm - y });
    win.loadFile(path.join(OVERLAY_DIR, 'border.html')).then(() => { if (!win.isDestroyed()) win.showInactive(); });
    this.borderWin = win;
  }

  hideBorder() {
    if (this.borderWin && !this.borderWin.isDestroyed()) this.borderWin.destroy();
    this.borderWin = null;
  }

  async openRecorder(anchor, config) {
    const w = 380, h = 56;
    let x, y;
    const wa = anchor.display ? anchor.display.workArea : anchor;
    if (anchor.display) {
      x = Math.round(anchor.x + anchor.width / 2 - w / 2);
      y = anchor.y + anchor.height + 10;
      if (y + h > wa.y + wa.height) y = anchor.y - h - 10;
      if (y < wa.y) y = wa.y + 10;
    } else {
      x = Math.round(wa.x + wa.width / 2 - w / 2);
      y = wa.y + 16;
    }
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
    const win = new BrowserWindow({
      x, y, width: w, height: h, frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
      alwaysOnTop: true, skipTaskbar: false, show: false, hasShadow: true, title: 'Capture Claude - 録画中',
      webPreferences: { preload: PRELOAD_OVERLAY, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.on('closed', () => { this.recorderWin = null; this.hideBorder(); this.pendingDisplaySource = null; });
    this.recorderWin = win;
    await win.loadFile(path.join(OVERLAY_DIR, 'recorder.html'));
    win.webContents.send('recorder:init', config);
    win.showInactive();
    this.onStatus({ type: 'recording', active: true });
  }

  stopRecording() {
    if (this.recorderWin && !this.recorderWin.isDestroyed()) this.recorderWin.webContents.send('recorder:stop');
  }

  recorderClosed() {
    if (this.recorderWin && !this.recorderWin.isDestroyed()) this.recorderWin.destroy();
    this.recorderWin = null;
    this.hideBorder();
    this.pendingDisplaySource = null;
    this.onStatus({ type: 'recording', active: false });
    this.restoreMain();
  }

  isRecording() { return !!this.recorderWin; }

  cancelSelection() { if (this.overlayResolve) this.overlayResolve(null); }
}

module.exports = { CaptureController, cropImage, grabScreens };
