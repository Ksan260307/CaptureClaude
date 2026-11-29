'use strict';
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const {
  app, BrowserWindow, ipcMain, dialog, shell, globalShortcut, Tray, Menu, nativeTheme, nativeImage, clipboard, screen,
} = require('electron');
const { Store } = require('./store');
const { ClaudeManager, cleanEnv, findClaudeExecutable } = require('./claude');
const { CaptureController } = require('./capture');
const { appIcon, trayIcon } = require('./icon');

const APP_ROOT = path.join(__dirname, '..', '..');
const isDev = process.argv.includes('--dev');
const SELFTEST = process.env.CC_SELFTEST; // 開発用: 画面を描画して PNG に保存し終了

app.setName('Capture Claude');
if (process.platform === 'win32') app.setAppUserModelId('com.captureclaude.app');

if (!SELFTEST && !app.requestSingleInstanceLock()) { app.quit(); }

let store, claude, capture, mainWin = null, tray = null, quitting = false, normalBounds = null;

function send(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function captureDir() {
  const dir = store.get('captureDir') || path.join(app.getPath('pictures'), 'CaptureClaude');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function dataUrlToBuffer(dataUrl) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl || '');
  if (!m) throw new Error('invalid data url');
  return { mime: m[1], buf: Buffer.from(m[2], 'base64') };
}

function fileUrl(p) { return pathToFileURL(p).href; }

// ---------------------------------------------------------------- ウィンドウ
function createMainWindow() {
  const s = store.get();
  const b = s.windowBounds && screen.getAllDisplays().some(d => {
    const a = d.workArea; return s.windowBounds.x < a.x + a.width && s.windowBounds.x + 100 > a.x && s.windowBounds.y >= a.y - 20 && s.windowBounds.y < a.y + a.height;
  }) ? s.windowBounds : { width: 980, height: 780 };
  mainWin = new BrowserWindow({
    ...b, minWidth: 380, minHeight: 480, show: false, title: 'Capture Claude', icon: appIcon(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17171a' : '#f7f7f8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false,
    },
  });
  mainWin.setMenuBarVisibility(false);
  if (s.alwaysOnTop) mainWin.setAlwaysOnTop(true, 'floating');
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => {
    if (!SELFTEST) { mainWin.show(); return; }
    mainWin.setPosition(-4000, -4000); mainWin.showInactive(); // 自己テスト: 画面外で描画
  });
  if (isDev) mainWin.webContents.openDevTools({ mode: 'detach' });

  mainWin.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); openExternal(url); } });

  const saveBounds = () => { if (mainWin && !mainWin.isDestroyed() && !mainWin.isMinimized() && !store.get('compact')) store.set({ windowBounds: mainWin.getBounds() }); };
  mainWin.on('resized', saveBounds);
  mainWin.on('moved', saveBounds);
  mainWin.on('close', (e) => {
    if (!quitting && store.get('minimizeToTray') && tray) { e.preventDefault(); mainWin.hide(); }
  });
  mainWin.on('closed', () => { mainWin = null; if (!store.get('minimizeToTray')) app.quit(); });
}

function toggleMain() {
  if (!mainWin) { createMainWindow(); return; }
  if (mainWin.isVisible() && mainWin.isFocused()) mainWin.hide();
  else { mainWin.show(); mainWin.focus(); }
}

function setCompact(on) {
  if (!mainWin) return;
  if (on) {
    normalBounds = mainWin.getBounds();
    const wa = screen.getDisplayMatching(normalBounds).workArea;
    const w = 420, h = Math.min(640, wa.height - 40);
    mainWin.setBounds({ x: wa.x + wa.width - w - 16, y: wa.y + wa.height - h - 16, width: w, height: h }, true);
  } else if (normalBounds || store.get('windowBounds')) {
    mainWin.setBounds(normalBounds || store.get('windowBounds'), true);
  }
}

// ---------------------------------------------------------------- トレイ / ショートカット
function buildTray() {
  if (tray) return;
  tray = new Tray(trayIcon(false));
  tray.setToolTip('Capture Claude');
  tray.on('click', toggleMain);
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const rec = capture && capture.isRecording();
  tray.setImage(trayIcon(rec));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Capture Claude を表示', click: () => { if (!mainWin) createMainWindow(); mainWin.show(); mainWin.focus(); } },
    { type: 'separator' },
    { label: '範囲キャプチャ（画像）', click: () => capture.selectRegion('image') },
    { label: '範囲録画（映像）', click: () => capture.selectRegion('video') },
    { label: '全画面キャプチャ', click: () => capture.captureFull('image') },
    { label: '前回の範囲で再キャプチャ', click: () => capture.captureRepeat('image') },
    ...(rec ? [{ label: '録画を停止', click: () => capture.stopRecording() }] : []),
    { type: 'separator' },
    { label: '終了', click: () => { quitting = true; app.quit(); } },
  ]));
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  const sc = store.get('shortcuts') || {};
  const map = {
    region: () => capture.selectRegion('image'),
    video: () => capture.selectRegion('video'),
    full: () => capture.captureFull('image'),
    repeat: () => capture.captureRepeat('image'),
    stopRecord: () => capture.stopRecording(),
    toggle: toggleMain,
  };
  const failed = [];
  for (const [k, fn] of Object.entries(map)) {
    if (!sc[k]) continue;
    try { if (!globalShortcut.register(sc[k], fn)) failed.push(sc[k]); } catch { failed.push(sc[k]); }
  }
  return failed;
}

function applySettings(prev, next) {
  nativeTheme.themeSource = next.theme || 'system';
  if (mainWin) {
    if (prev.alwaysOnTop !== next.alwaysOnTop) mainWin.setAlwaysOnTop(!!next.alwaysOnTop, 'floating');
    if (prev.compact !== next.compact) setCompact(!!next.compact);
  }
  if (JSON.stringify(prev.shortcuts) !== JSON.stringify(next.shortcuts)) {
    const failed = registerShortcuts();
    if (failed.length) send('app:status', { type: 'error', message: '登録できないショートカット: ' + failed.join(', ') });
  }
  if (prev.minimizeToTray !== next.minimizeToTray && next.minimizeToTray) buildTray();
  if (prev.model !== next.model || prev.permissionMode !== next.permissionMode) claude.applyLive();
}

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

function openLogin() {
  const exe = findClaudeExecutable(APP_ROOT);
  const env = cleanEnv();
  if (process.platform === 'win32') {
    const cmd = exe === 'claude' ? 'claude' : `""${exe}""`;
    spawn('cmd.exe', ['/c', `start "Claude Code ログイン" cmd /k ${cmd}`], { env, detached: true, windowsVerbatimArguments: true, cwd: app.getPath('home') }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', ['-a', 'Terminal', exe], { env, detached: true }).unref();
  } else {
    spawn('x-terminal-emulator', ['-e', exe], { env, detached: true }).unref();
  }
  return exe;
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle('settings:get', () => store.get());
  ipcMain.handle('settings:set', (_e, patch) => {
    const prev = { ...store.get() };
    const next = store.set(patch || {});
    applySettings(prev, next);
    send('settings:changed', next);
    return next;
  });
  ipcMain.handle('settings:reset', () => {
    const prev = { ...store.get() };
    const next = store.reset();
    applySettings(prev, next);
    send('settings:changed', next);
    return next;
  });
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(), platform: process.platform, userData: app.getPath('userData'),
    electron: process.versions.electron, claudeExe: findClaudeExecutable(APP_ROOT),
  }));
  ipcMain.handle('app:openExternal', (_e, url) => openExternal(url));
  ipcMain.handle('app:openLogin', () => openLogin());
  ipcMain.handle('window:setProtected', (_e, on) => { if (mainWin) mainWin.setContentProtection(!!on); });
  ipcMain.handle('window:focus', () => { if (mainWin) { mainWin.show(); mainWin.focus(); } });
  ipcMain.handle('window:flash', () => { if (mainWin && !mainWin.isFocused()) mainWin.flashFrame(true); });

  ipcMain.handle('dialog:pickFolder', async (_e, current) => {
    const r = await dialog.showOpenDialog(mainWin, { title: '作業フォルダを選択', defaultPath: current || store.get('cwd'), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('dialog:pickFiles', async () => {
    const r = await dialog.showOpenDialog(mainWin, { title: 'ファイルを添付', properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('fs:exists', (_e, p) => { try { return fs.statSync(p).isDirectory() ? 'dir' : 'file'; } catch { return null; } });
  ipcMain.handle('fs:readImageFile', (_e, p) => {
    const ext = path.extname(p).toLowerCase().replace('.', '');
    const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }[ext];
    if (!mime) return null;
    return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
  });

  // ---- Claude
  ipcMain.handle('claude:send', async (_e, content) => { await claude.send(content); return true; });
  ipcMain.handle('claude:interrupt', () => claude.interrupt());
  ipcMain.handle('claude:reset', () => claude.reset());
  ipcMain.handle('claude:resume', (_e, sessionId) => claude.resume(sessionId));
  ipcMain.handle('claude:permission', (_e, id, decision) => claude.respondPermission(id, decision));
  ipcMain.handle('claude:state', () => ({ busy: claude.busy, sessionId: claude.sessionId, running: !!claude.q }));

  // ---- キャプチャ
  ipcMain.handle('capture:region', (_e, mode) => capture.selectRegion(mode || 'image'));
  ipcMain.handle('capture:full', (_e, mode) => capture.captureFull(mode || 'image'));
  ipcMain.handle('capture:repeat', (_e, mode) => capture.captureRepeat(mode || 'image'));
  ipcMain.handle('capture:listWindows', () => capture.listWindows());
  ipcMain.handle('capture:window', (_e, id, mode) => capture.captureWindow(id, mode || 'image'));
  ipcMain.handle('capture:stopRecord', () => capture.stopRecording());
  ipcMain.handle('capture:grabRegion', (_e, region) => capture.grabRegion(region));
  ipcMain.handle('capture:liveBorder', (_e, region) => {
    if (!region) { capture.hideBorder(); return; }
    const d = screen.getAllDisplays().find(x => String(x.id) === String(region.displayId));
    if (!d) return;
    const r = region.rect, b = d.bounds;
    capture.showBorder({ x: b.x + r.x, y: b.y + r.y, width: r.width, height: r.height }, b);
  });

  // ---- ファイル
  ipcMain.handle('files:saveImage', (_e, dataUrl, prefix) => {
    const { mime, buf } = dataUrlToBuffer(dataUrl);
    const ext = mime === 'image/jpeg' ? 'jpg' : (mime.split('/')[1] || 'png');
    const p = path.join(captureDir(), `${prefix || 'capture'}-${stamp()}.${ext}`);
    fs.writeFileSync(p, buf);
    return { path: p, url: fileUrl(p) };
  });
  ipcMain.handle('files:openFolder', (_e, dir) => shell.openPath(dir || captureDir()));
  ipcMain.handle('files:showItem', (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('files:openPath', (_e, p) => shell.openPath(p));
  ipcMain.handle('files:captureDir', () => captureDir());
  ipcMain.handle('clipboard:writeImage', (_e, dataUrl) => { clipboard.writeImage(nativeImage.createFromDataURL(dataUrl)); return true; });
  ipcMain.handle('clipboard:writeText', (_e, text) => { clipboard.writeText(String(text)); return true; });
  ipcMain.handle('export:save', async (_e, text, defaultName) => {
    const r = await dialog.showSaveDialog(mainWin, { title: '会話をエクスポート', defaultPath: path.join(app.getPath('documents'), defaultName || 'conversation.md'), filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'Text', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, text, 'utf8');
    return r.filePath;
  });

  // ---- 履歴
  ipcMain.handle('history:list', () => store.listHistory());
  ipcMain.handle('history:load', (_e, id) => store.loadHistory(id));
  ipcMain.handle('history:save', (_e, conv) => store.saveHistory(conv));
  ipcMain.handle('history:delete', (_e, id) => store.deleteHistory(id));

  // ---- オーバーレイ / 録画ウィンドウ
  ipcMain.on('overlay:done', (e, payload) => capture.overlayDone(e.sender, payload));
  ipcMain.on('recorder:finished', (_e, payload) => {
    try {
      if (payload && !payload.cancelled) {
        const dir = captureDir();
        const base = `rec-${stamp()}`;
        let videoPath = null;
        if (payload.video && payload.video.byteLength) {
          videoPath = path.join(dir, base + '.webm');
          fs.writeFileSync(videoPath, Buffer.from(payload.video));
        }
        const frameDir = path.join(dir, base);
        fs.mkdirSync(frameDir, { recursive: true });
        const frames = (payload.frames || []).map((f, i) => {
          const { buf } = dataUrlToBuffer(f.dataUrl);
          const p = path.join(frameDir, `frame-${String(i + 1).padStart(2, '0')}.jpg`);
          fs.writeFileSync(p, buf);
          return { dataUrl: f.dataUrl, t: f.t, path: p, url: fileUrl(p) };
        });
        send('capture:video', {
          videoPath, videoUrl: videoPath ? fileUrl(videoPath) : null, frames, duration: payload.duration,
          width: payload.width, height: payload.height, totalSampled: payload.totalSampled,
        });
      }
    } catch (err) {
      send('app:status', { type: 'error', message: '録画の保存に失敗しました: ' + err.message });
    } finally {
      capture.recorderClosed();
      updateTrayMenu();
    }
  });
  ipcMain.on('recorder:error', (_e, message) => {
    if (SELFTEST) console.log('recorder error:', message);
    send('app:status', { type: 'error', message: '録画エラー: ' + message });
    capture.recorderClosed();
    updateTrayMenu();
  });
}

// ---------------------------------------------------------------- 起動
app.whenReady().then(async () => {
  store = new Store();
  if (!isDev) Menu.setApplicationMenu(null);
  nativeTheme.themeSource = store.get('theme') || 'system';
  claude = new ClaudeManager({ emit: (ev) => send('claude:event', ev), getSettings: () => store.get() });
  capture = new CaptureController({
    getMainWindow: () => mainWin,
    store,
    onImage: (dataUrl, meta) => send('capture:image', { dataUrl, meta }),
    onStatus: (st) => { send('app:status', st); if (st.type === 'recording') updateTrayMenu(); },
  });
  registerIpc();
  createMainWindow();
  if (!SELFTEST) {
    buildTray();
    const failed = registerShortcuts();
    if (failed.length) setTimeout(() => send('app:status', { type: 'error', message: '登録できないショートカット: ' + failed.join(', ') }), 2000);
  }

  if (SELFTEST) {
    // 例: CC_SELFTEST=out.png CC_SELFTEST_JS="openSettings()" で UI を描画して保存
    mainWin.webContents.once('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, 800));
      app.on('web-contents-created', (_e, wc) => wc.on('console-message', (...a) => {
        const d = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : { message: a[2] };
        console.log('[child] ' + d.message);
      }));
      if (process.env.CC_SELFTEST_OVERLAY) {
        // 範囲選択オーバーレイの検証: ドラッグを模擬して選択→添付まで
        const p = capture.selectRegion('image');
        await new Promise(r => setTimeout(r, 1800));
        const ov = capture.overlays.find(w => !w.isDestroyed() && String(w.__displayId) === String(screen.getPrimaryDisplay().id)) || capture.overlays[0];
        if (ov) {
          const wc = ov.webContents;
          wc.sendInputEvent({ type: 'mouseDown', x: 200, y: 160, button: 'left', clickCount: 1 });
          for (let i = 1; i <= 10; i++) wc.sendInputEvent({ type: 'mouseMove', x: 200 + i * 50, y: 160 + i * 28, button: 'left' });
          await new Promise(r => setTimeout(r, 300));
          fs.writeFileSync(process.env.CC_SELFTEST_OVERLAY, (await wc.capturePage()).toPNG());
          wc.sendInputEvent({ type: 'mouseUp', x: 700, y: 440, button: 'left', clickCount: 1 });
        } else console.log('no overlay window');
        console.log('overlay result', JSON.stringify(await p));
        await new Promise(r => setTimeout(r, 1000));
      }
      if (process.env.CC_SELFTEST_RECORD) {
        // 録画パイプラインの検証: 主ディスプレイの一部を数秒録画して添付まで行う
        const d = screen.getPrimaryDisplay();
        const sentVideo = new Promise(r => ipcMain.once('recorder:finished', () => setTimeout(r, 1200)));
        await capture.startRecording({ kind: 'region', display: d, rect: { x: 80, y: 80, width: 640, height: 360 } });
        await new Promise(r => setTimeout(r, Number(process.env.CC_SELFTEST_RECORD) || 3000));
        capture.stopRecording();
        await Promise.race([sentVideo, new Promise(r => setTimeout(r, 15000))]);
        console.log('record test done');
      }
      const js = process.env.CC_SELFTEST_JS_FILE ? fs.readFileSync(process.env.CC_SELFTEST_JS_FILE, 'utf8') : process.env.CC_SELFTEST_JS;
      if (js) {
        try { const r = await mainWin.webContents.executeJavaScript(js); console.log('selftest js ok', js.length, JSON.stringify(r)); } catch (e) { console.error('selftest js error', e); }
        await new Promise(r => setTimeout(r, 600));
      }
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(SELFTEST, img.toPNG());
      console.log('SELFTEST saved', SELFTEST);
      quitting = true;
      app.exit(0);
    });
    mainWin.webContents.on('console-message', (...args) => {
      const d = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
      console.log(`[renderer:${d.level}] ${d.message} (${d.sourceId || ''}:${d.lineNumber || ''})`);
    });
  }
});

app.on('second-instance', () => { if (mainWin) { mainWin.show(); mainWin.focus(); } });
app.on('before-quit', () => { quitting = true; try { claude && claude.stop(); } catch { /* ignore */ } });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {
  if (!store || !store.get('minimizeToTray')) app.quit();
});
