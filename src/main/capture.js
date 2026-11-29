'use strict';
// 画面キャプチャ: スクリーンショット取得、範囲選択オーバーレイ、録画用ウィンドウ群
//
// すべてのキャプチャ操作は結果を返す（UI からも API からも同じ関数を使う）。
//   opts.api   : true なら終了後にウィンドウを勝手に前面へ出さない（元が表示中なら戻すだけ）
//   opts.delay : 遅延秒数（未指定なら設定値）
//   opts.raw   : true なら添付せず { dataUrl, meta } を返す
const path = require('path');
const { BrowserWindow, desktopCapturer, screen, session } = require('electron');

const PRELOAD_OVERLAY = path.join(__dirname, '..', 'preload', 'overlay-preload.js');
const OVERLAY_DIR = path.join(__dirname, '..', 'overlay');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

class CaptureError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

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

/** displayId（省略時は主ディスプレイ）と矩形を検証して { display, rect } を返す */
function resolveRegion(region) {
  const displays = screen.getAllDisplays();
  const display = region && region.displayId != null
    ? displays.find(d => String(d.id) === String(region.displayId))
    : screen.getPrimaryDisplay();
  if (!display) throw new CaptureError('指定されたディスプレイが見つかりません: ' + region.displayId, 404);
  const src = (region && region.rect) || region || {};
  const full = { x: 0, y: 0, width: display.bounds.width, height: display.bounds.height };
  const rect = src.width != null ? {
    x: Math.max(0, Math.round(Number(src.x) || 0)), y: Math.max(0, Math.round(Number(src.y) || 0)),
    width: Math.round(Number(src.width)), height: Math.round(Number(src.height)),
  } : full;
  rect.width = Math.min(rect.width, display.bounds.width - rect.x);
  rect.height = Math.min(rect.height, display.bounds.height - rect.y);
  if (!(rect.width >= 2 && rect.height >= 2)) throw new CaptureError('矩形が不正です（ディスプレイの範囲内で width/height を指定してください）');
  return { display, rect };
}

class CaptureController {
  /**
   * @param {object} deps
   * @param {(dataUrl: string, meta: object) => Promise<object>} deps.onImage 画像を添付し、添付情報を返す
   * @param {(status: object) => void} deps.onStatus
   */
  constructor({ getMainWindow, store, onImage, onStatus }) {
    this.getMainWindow = getMainWindow;
    this.store = store;
    this.onImage = onImage;
    this.onStatus = onStatus || (() => {});
    this.overlays = [];
    this.selecting = false;
    this.borderWin = null;
    this.recorderWin = null;
    this.countdownWin = null;
    this.pendingDisplaySource = null;
    this.wasVisible = false;
    this.recState = null; // { startedAt, paused, elapsed, frames, target }
    this.recordingPromise = null;
    this.recordingResolve = null;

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

  restoreMain(opts = {}) {
    const win = this.getMainWindow();
    if (!win) return;
    if (opts.api) {
      // API 経由: 元々表示されていた場合だけ戻す（フォーカスは奪わない）
      if (this.wasVisible && !win.isVisible()) win.showInactive();
      return;
    }
    if (!win.isVisible() || win.isMinimized()) win.show();
    win.focus();
  }

  delayOf(opts) { return opts.delay != null ? Number(opts.delay) || 0 : (this.settings().captureDelay || 0); }

  async deliver(dataUrl, meta, opts) {
    if (opts.raw) return { dataUrl, meta };
    const attachment = await this.onImage(dataUrl, meta);
    return { attachment, meta };
  }

  fail(e, label, opts) {
    this.restoreMain(opts);
    if (!opts.api) this.onStatus({ type: 'error', message: `${label}に失敗しました: ${e.message}` });
    throw e;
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
    for (let i = Math.round(sec); i > 0; i--) {
      if (win.isDestroyed()) break;
      win.webContents.send('countdown', i);
      await sleep(1000);
    }
    if (!win.isDestroyed()) win.destroy();
    this.countdownWin = null;
    await sleep(80);
  }

  /**
   * 範囲選択オーバーレイを開く。mode: image | video | live
   * 戻り値: キャンセル時 null。image → { attachment, meta, region }、video → { recording: true, region }、live → region
   */
  async selectRegion(mode = 'image', opts = {}) {
    if (this.selecting) throw new CaptureError('すでに範囲選択中です', 409);
    if (mode === 'video' && this.recorderWin) throw new CaptureError('すでに録画中です', 409);
    this.selecting = true;
    try {
      await this.hideMain();
      await this.countdown(mode === 'live' ? 0 : this.delayOf(opts));
      const shots = await grabScreens();
      if (!shots.length) throw new Error('スクリーンショットを取得できませんでした');
      const result = await this.openOverlays(shots, mode);
      if (!result) { this.restoreMain(opts); return null; }
      const shot = shots.find(s => String(s.display.id) === String(result.displayId)) || shots[0];
      const region = { displayId: shot.display.id, rect: result.rect, displayBounds: shot.display.bounds };
      this.store.set({ lastRegion: region });
      if (mode === 'image') {
        const img = cropImage(shot.image, shot.display, result.rect);
        this.restoreMain(opts);
        return { ...(await this.deliver(img.toDataURL(), { source: 'region', region }, opts)), region };
      }
      if (mode === 'video') {
        await this.startRecording({ kind: 'region', display: shot.display, rect: result.rect }, opts);
        return { recording: true, region };
      }
      this.restoreMain(opts);
      return region;
    } catch (e) {
      return this.fail(e, 'キャプチャ', opts);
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
        win.once('ready-to-show', () => win.show());
        win.on('closed', () => { this.overlays = this.overlays.filter(w => w !== win); });
        this.overlays.push(win);
      }
      // カーソルのあるディスプレイにフォーカス
      setTimeout(() => {
        const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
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

  cancelSelection() { if (this.overlayResolve) { this.overlayResolve(null); return true; } return false; }

  /** フルスクリーン（opts.displayId 指定時はそのディスプレイ、なければカーソルのあるディスプレイ） */
  async captureFull(mode = 'image', opts = {}) {
    const d = opts.displayId != null
      ? resolveRegion({ displayId: opts.displayId }).display
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const rect = { x: 0, y: 0, width: d.bounds.width, height: d.bounds.height };
    const region = { displayId: d.id, rect, displayBounds: d.bounds };
    if (mode === 'live') { this.store.set({ lastRegion: region }); return region; }
    return this.captureRect(region, mode, opts);
  }

  /** 前回と同じ範囲 */
  async captureRepeat(mode = 'image', opts = {}) {
    const last = this.settings().lastRegion;
    const d = last && screen.getAllDisplays().find(x => String(x.id) === String(last.displayId));
    if (!last || !d) {
      if (opts.api) throw new CaptureError('前回の範囲がありません', 404);
      return this.selectRegion(mode, opts);
    }
    if (mode === 'live') return last;
    return this.captureRect(last, mode, opts);
  }

  /** 指定矩形（対話なし）。region: { displayId?, rect:{x,y,width,height} } または { displayId?, x, y, width, height } */
  async captureRect(region, mode = 'image', opts = {}) {
    const { display, rect } = resolveRegion(region);
    const reg = { displayId: display.id, rect, displayBounds: display.bounds };
    if (mode === 'live') return reg;
    if (mode === 'video' && this.recorderWin) throw new CaptureError('すでに録画中です', 409);
    try {
      await this.hideMain();
      await this.countdown(this.delayOf(opts));
      this.store.set({ lastRegion: reg });
      if (mode === 'video') {
        await this.startRecording({ kind: 'region', display, rect }, opts);
        return { recording: true, region: reg };
      }
      const dataUrl = await this.grabRegion(reg);
      this.restoreMain(opts);
      const full = rect.x === 0 && rect.y === 0 && rect.width === display.bounds.width && rect.height === display.bounds.height;
      return { ...(await this.deliver(dataUrl, { source: full ? 'fullscreen' : (opts.source || 'region'), region: reg }, opts)), region: reg };
    } catch (e) {
      return this.fail(e, 'キャプチャ', opts);
    }
  }

  /** 指定範囲を静止画で取得（ライブ監視でも使用） */
  async grabRegion(region) {
    const shots = await grabScreens();
    const shot = shots.find(s => String(s.display.id) === String(region.displayId)) || shots[0];
    if (!shot) throw new Error('ディスプレイが見つかりません');
    return cropImage(shot.image, shot.display, region.rect).toDataURL();
  }

  listDisplays() {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map(d => ({
      id: d.id, primary: d.id === primary, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor, label: d.label || '',
    }));
  }

  /** ウィンドウ一覧（thumbs: サムネイルを含める） */
  async listWindows(thumbs = true) {
    const size = thumbs ? { width: 320, height: 200 } : { width: 0, height: 0 };
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: size, fetchWindowIcons: thumbs });
    const mainWin = this.getMainWindow();
    const selfId = mainWin ? mainWin.getMediaSourceId() : '';
    return sources
      .filter(s => s.id !== selfId && s.name && !/^Capture Claude/.test(s.name))
      .map(s => ({
        id: s.id, name: s.name,
        thumb: thumbs && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null,
        icon: thumbs && s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
      }));
  }

  async captureWindow(sourceId, mode = 'image', opts = {}) {
    if (mode === 'video' && this.recorderWin) throw new CaptureError('すでに録画中です', 409);
    try {
      await this.hideMain();
      await this.countdown(this.delayOf(opts));
      if (mode === 'video') {
        await this.startRecording({ kind: 'window', sourceId }, opts);
        return { recording: true, windowId: sourceId };
      }
      const displays = screen.getAllDisplays();
      let maxW = 0, maxH = 0;
      for (const d of displays) { maxW = Math.max(maxW, d.bounds.width * d.scaleFactor); maxH = Math.max(maxH, d.bounds.height * d.scaleFactor); }
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: Math.round(maxW), height: Math.round(maxH) } });
      const src = sources.find(s => s.id === sourceId);
      this.restoreMain(opts);
      if (!src || src.thumbnail.isEmpty()) throw new CaptureError('ウィンドウが見つかりません（最小化されている可能性があります）', 404);
      return await this.deliver(src.thumbnail.toDataURL(), { source: 'window', name: src.name }, opts);
    } catch (e) {
      return this.fail(e, 'ウィンドウキャプチャ', opts);
    }
  }

  // ---------------- 録画 ----------------
  async startRecording(target, opts = {}) {
    if (this.recorderWin) throw new CaptureError('すでに録画中です', 409);
    let source, crop = null, anchor;
    if (target.kind === 'window') {
      source = await findWindowSource(target.sourceId);
      anchor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    } else {
      source = await findScreenSource(target.display.id);
      crop = { rect: target.rect, displayWidth: target.display.bounds.width, displayHeight: target.display.bounds.height };
      const b = target.display.bounds;
      const abs = { x: b.x + target.rect.x, y: b.y + target.rect.y, width: target.rect.width, height: target.rect.height };
      if (source) this.showBorder(abs, b);
      anchor = { ...abs, display: target.display };
    }
    if (!source) { this.restoreMain(opts); throw new CaptureError('録画ソースが見つかりません', 404); }
    this.pendingDisplaySource = source;
    this.recordOpts = opts;
    this.recState = {
      startedAt: Date.now(), paused: false, elapsed: 0, frames: 0, ready: false,
      target: target.kind === 'window' ? { kind: 'window', windowId: target.sourceId, name: source.name } : { kind: 'region', displayId: target.display.id, rect: target.rect },
    };
    this.recordingPromise = new Promise(r => { this.recordingResolve = r; });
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
    win.on('closed', () => {
      if (this.recorderWin === win) this.finishRecording({ cancelled: true, reason: '録画ウィンドウが閉じられました' });
    });
    this.recorderWin = win;
    await win.loadFile(path.join(OVERLAY_DIR, 'recorder.html'));
    win.webContents.send('recorder:init', config);
    win.showInactive();
    this.onStatus({ type: 'recording', active: true });
  }

  /** 録画バーへ命令を送る: stop | cancel | pause | resume | toggle */
  recorderCommand(cmd) {
    if (!this.recorderWin || this.recorderWin.isDestroyed()) return false;
    this.recorderWin.webContents.send('recorder:command', cmd);
    return true;
  }

  stopRecording() { return this.recorderCommand('stop'); }

  updateRecState(s) {
    if (!this.recState) return;
    Object.assign(this.recState, s);
    this.onStatus({ type: 'recording-state', state: this.recordingStatus() });
  }

  recordingStatus() {
    if (!this.recState) return { recording: false };
    return { recording: true, ...this.recState };
  }

  /** 録画終了（成功・破棄・エラー）を確定し、待機中の Promise を解決する */
  finishRecording(result) {
    const resolve = this.recordingResolve;
    this.recordingResolve = null;
    if (this.recorderWin && !this.recorderWin.isDestroyed()) {
      const w = this.recorderWin;
      this.recorderWin = null;
      w.destroy();
    }
    this.recorderWin = null;
    this.hideBorder();
    this.pendingDisplaySource = null;
    this.recState = null;
    this.onStatus({ type: 'recording', active: false });
    this.restoreMain(this.recordOpts || {});
    this.recordOpts = null;
    if (resolve) resolve(result);
  }

  isRecording() { return !!this.recorderWin; }
}

module.exports = { CaptureController, CaptureError, cropImage, grabScreens, resolveRegion };
