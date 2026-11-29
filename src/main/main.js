'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const {
  app, BrowserWindow, ipcMain, dialog, shell, globalShortcut, Tray, Menu, nativeTheme, nativeImage, screen,
} = require('electron');
const clip = require('./clip');
const { Store } = require('./store');
const { ClaudeManager, cleanEnv, findClaudeExecutable } = require('./claude');
const { CaptureController } = require('./capture');
const { RendererBridge } = require('./bridge');
const { ApiServer } = require('./api');
const buildRoutes = require('./routes');
const { appIcon, trayIcon } = require('./icon');

const APP_ROOT = path.join(__dirname, '..', '..');
const isDev = process.argv.includes('--dev');
const SELFTEST = process.env.CC_SELFTEST; // 開発用: 画面を描画して PNG に保存し終了
const HEADLESS = !!(SELFTEST || process.env.CC_HEADLESS); // 開発用: 画面外で起動（トレイ・ショートカットなし）

app.setName('Capture Claude');
if (process.env.CC_USER_DATA) app.setPath('userData', path.resolve(process.env.CC_USER_DATA)); // 開発・テスト用
if (process.platform === 'win32') app.setAppUserModelId('com.captureclaude.app');

if (!HEADLESS && !app.requestSingleInstanceLock()) { app.quit(); }

let store, claude, capture, bridge, apiServer, mainWin = null, tray = null, quitting = false, normalBounds = null;

function send(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}

function broadcast(type, data) { if (apiServer) apiServer.broadcast(type, data); }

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

function appInfo() {
  return {
    name: 'Capture Claude', version: app.getVersion(), platform: process.platform, userData: app.getPath('userData'),
    electron: process.versions.electron, claudeExe: findClaudeExecutable(APP_ROOT),
  };
}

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
  mainWin.webContents.on('did-start-loading', () => bridge.reset());
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => {
    if (!HEADLESS) { mainWin.show(); return; }
    mainWin.setPosition(-4000, -4000); mainWin.showInactive(); // 自己テスト: 画面外で描画
  });
  if (isDev) mainWin.webContents.openDevTools({ mode: 'detach' });

  mainWin.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); openExternal(url); } });

  const saveBounds = () => { if (!HEADLESS && mainWin && !mainWin.isDestroyed() && !mainWin.isMinimized() && !store.get('compact')) store.set({ windowBounds: mainWin.getBounds() }); };
  mainWin.on('resized', saveBounds);
  mainWin.on('moved', saveBounds);
  mainWin.on('close', (e) => {
    if (!quitting && store.get('minimizeToTray') && tray) { e.preventDefault(); mainWin.hide(); }
  });
  mainWin.on('closed', () => { mainWin = null; bridge.reset(); if (!store.get('minimizeToTray')) app.quit(); });
}

function showMain() {
  if (!mainWin) createMainWindow();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

function toggleMain() {
  if (!mainWin) { createMainWindow(); return; }
  if (mainWin.isVisible() && mainWin.isFocused()) mainWin.hide();
  else showMain();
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

/** API 用のウィンドウ操作 */
function windowControl(b = {}) {
  if (!mainWin) createMainWindow();
  const actions = {
    show: () => showMain(), focus: () => showMain(), hide: () => mainWin.hide(), toggle: () => toggleMain(),
    minimize: () => mainWin.minimize(), restore: () => showMain(),
  };
  if (b.action) {
    if (!actions[b.action]) { const e = new Error('action は ' + Object.keys(actions).join(' / ') + ' のいずれかです'); e.status = 400; throw e; }
    actions[b.action]();
  }
  const patch = {};
  if (typeof b.compact === 'boolean') patch.compact = b.compact;
  if (typeof b.alwaysOnTop === 'boolean') patch.alwaysOnTop = b.alwaysOnTop;
  if (Object.keys(patch).length) updateSettings(patch);
  if (b.bounds && mainWin) mainWin.setBounds({ ...mainWin.getBounds(), ...b.bounds });
  return { visible: mainWin.isVisible(), focused: mainWin.isFocused(), minimized: mainWin.isMinimized(), bounds: mainWin.getBounds(), compact: !!store.get('compact'), alwaysOnTop: !!store.get('alwaysOnTop') };
}

// ---------------------------------------------------------------- トレイ / ショートカット
const quiet = (p) => Promise.resolve(p).catch(() => {}); // エラーは画面に通知済み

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
  const api = apiServer && apiServer.info();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Capture Claude を表示', click: showMain },
    { type: 'separator' },
    { label: '範囲キャプチャ（画像）', click: () => quiet(capture.selectRegion('image')) },
    { label: '範囲録画（映像）', click: () => quiet(capture.selectRegion('video')) },
    { label: '全画面キャプチャ', click: () => quiet(capture.captureFull('image')) },
    { label: '前回の範囲で再キャプチャ', click: () => quiet(capture.captureRepeat('image')) },
    ...(rec ? [{ label: '録画を停止', click: () => capture.stopRecording() }] : []),
    { type: 'separator' },
    { label: api && api.running ? `API: ${api.url}` : 'API: 停止中', enabled: false },
    { type: 'separator' },
    { label: '終了', click: () => { quitting = true; app.quit(); } },
  ]));
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  if (HEADLESS) return [];
  const sc = store.get('shortcuts') || {};
  const map = {
    region: () => quiet(capture.selectRegion('image')),
    video: () => quiet(capture.selectRegion('video')),
    full: () => quiet(capture.captureFull('image')),
    repeat: () => quiet(capture.captureRepeat('image')),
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

// ---------------------------------------------------------------- 設定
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
  if (prev.minimizeToTray !== next.minimizeToTray && next.minimizeToTray && !HEADLESS) buildTray();
  if (prev.model !== next.model || prev.permissionMode !== next.permissionMode) claude.applyLive();
  if (prev.apiEnabled !== next.apiEnabled || prev.apiPort !== next.apiPort || prev.apiToken !== next.apiToken) {
    // 応答を返し終えてから再起動する（API 経由でポート変更した場合など）
    setTimeout(() => apiServer.start().then(() => { send('api:changed', apiServer.info()); updateTrayMenu(); }), 300);
  }
}

function updateSettings(patch) {
  const prev = { ...store.get() };
  const next = store.set(patch || {});
  applySettings(prev, next);
  send('settings:changed', next);
  const { apiToken, ...safe } = next;
  broadcast('settings', safe);
  return next;
}

function resetSettings() {
  const prev = { ...store.get() };
  const next = store.reset();
  applySettings(prev, next);
  send('settings:changed', next);
  return next;
}

function ensureApiToken() {
  if (!store.get('apiToken')) store.set({ apiToken: crypto.randomBytes(24).toString('hex') });
}

/** スクリプトから API を見つけられるよう、接続情報を userData/api.json に書き出す */
function writeApiFile(info) {
  const file = path.join(app.getPath('userData'), 'api.json');
  try {
    if (info) fs.writeFileSync(file, JSON.stringify({ ...info, pid: process.pid }, null, 2));
    else if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch { /* ignore */ }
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

/** 録画バーから届いた動画・フレームを保存して添付する */
async function saveRecording(payload) {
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
  return bridge.call('attachments.addVideo', {
    videoPath, videoUrl: videoPath ? fileUrl(videoPath) : null, frames, duration: payload.duration,
    width: payload.width, height: payload.height, totalSampled: payload.totalSampled,
  }, 60000);
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle('settings:get', () => store.get());
  ipcMain.handle('settings:set', (_e, patch) => updateSettings(patch));
  ipcMain.handle('settings:reset', () => resetSettings());
  ipcMain.handle('app:info', () => appInfo());
  ipcMain.handle('app:openExternal', (_e, url) => openExternal(url));
  ipcMain.handle('app:openLogin', () => openLogin());
  ipcMain.handle('apiServer:info', () => ({ ...apiServer.info(), token: store.get('apiToken'), file: path.join(app.getPath('userData'), 'api.json') }));
  ipcMain.handle('apiServer:regenerate', async () => {
    updateSettings({ apiToken: crypto.randomBytes(24).toString('hex') });
    await new Promise(r => setTimeout(r, 600));
    return { ...apiServer.info(), token: store.get('apiToken') };
  });
  ipcMain.handle('window:setProtected', (_e, on) => { if (mainWin) mainWin.setContentProtection(!!on); });
  ipcMain.handle('window:focus', () => showMain());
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

  // ---- キャプチャ（エラーは capture 側で画面に通知済みなので null を返す）
  const safe = (p) => p.catch(() => null);
  ipcMain.handle('capture:region', (_e, mode) => safe(capture.selectRegion(mode || 'image')));
  ipcMain.handle('capture:full', (_e, mode) => safe(capture.captureFull(mode || 'image')));
  ipcMain.handle('capture:repeat', (_e, mode) => safe(capture.captureRepeat(mode || 'image')));
  ipcMain.handle('capture:listWindows', () => capture.listWindows());
  ipcMain.handle('capture:window', (_e, id, mode) => safe(capture.captureWindow(id, mode || 'image')));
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
  ipcMain.handle('clipboard:writeImage', async (_e, dataUrl) => { await clip.writeImage(nativeImage.createFromDataURL(dataUrl)); return true; });
  ipcMain.handle('clipboard:writeText', async (_e, text) => { await clip.writeText(text); return true; });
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
  ipcMain.on('recorder:state', (_e, st) => capture.updateRecState(st));
  ipcMain.on('recorder:finished', async (_e, payload) => {
    if (!payload || payload.cancelled) { capture.finishRecording({ cancelled: true }); updateTrayMenu(); return; }
    try {
      const attachment = await saveRecording(payload);
      capture.finishRecording({ attachment });
    } catch (err) {
      send('app:status', { type: 'error', message: '録画の保存に失敗しました: ' + err.message });
      capture.finishRecording({ error: err.message });
    }
    updateTrayMenu();
  });
  ipcMain.on('recorder:error', (_e, message) => {
    if (SELFTEST) console.log('recorder error:', message);
    send('app:status', { type: 'error', message: '録画エラー: ' + message });
    capture.finishRecording({ error: message });
    updateTrayMenu();
  });
}

// ---------------------------------------------------------------- 起動
app.whenReady().then(async () => {
  store = new Store();
  ensureApiToken();
  if (!isDev) Menu.setApplicationMenu(null);
  nativeTheme.themeSource = store.get('theme') || 'system';
  bridge = new RendererBridge(() => mainWin);
  claude = new ClaudeManager({
    emit: (ev) => { send('claude:event', ev); broadcast('claude', ev); },
    getSettings: () => store.get(),
  });
  capture = new CaptureController({
    getMainWindow: () => mainWin,
    store,
    onImage: (dataUrl, meta) => bridge.call('attachments.add', { image: dataUrl, meta, fromCapture: true }, 60000),
    onStatus: (st) => {
      if (st.type !== 'recording-state') send('app:status', st);
      broadcast(st.type === 'error' ? 'status' : 'recording', st);
      if (st.type === 'recording') updateTrayMenu();
    },
  });
  bridge.onEvent((type, data) => broadcast(type, data));
  apiServer = new ApiServer({
    getConfig: () => store.get(),
    routes: buildRoutes({
      store, claude, capture, bridge,
      info: appInfo,
      endpoints: () => apiServer.endpoints(),
      updateSettings, resetSettings, windowControl, openLogin, captureDir,
      openFolder: (dir) => shell.openPath(dir),
      quit: () => { quitting = true; app.quit(); },
    }),
    onStateChange: writeApiFile,
  });
  registerIpc();
  createMainWindow();
  await apiServer.start();
  if (!HEADLESS) {
    buildTray();
    const failed = registerShortcuts();
    if (failed.length) setTimeout(() => send('app:status', { type: 'error', message: '登録できないショートカット: ' + failed.join(', ') }), 2000);
  }
  const api = apiServer.info();
  if (api.enabled && api.error) setTimeout(() => send('app:status', { type: 'error', message: 'API を起動できません: ' + api.error }), 2000);
  if (HEADLESS) console.log('API', JSON.stringify(api));

  if (SELFTEST) {
    // 例: CC_SELFTEST=out.png CC_SELFTEST_JS_FILE=script.js で UI を描画して保存
    mainWin.webContents.once('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, 800));
      const js = process.env.CC_SELFTEST_JS_FILE ? fs.readFileSync(process.env.CC_SELFTEST_JS_FILE, 'utf8') : process.env.CC_SELFTEST_JS;
      if (js) {
        try { const r = await mainWin.webContents.executeJavaScript(js); console.log('selftest js ok', JSON.stringify(r)); } catch (e) { console.error('selftest js error', e); }
        await new Promise(r => setTimeout(r, 600));
      }
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(SELFTEST, img.toPNG());
      console.log('SELFTEST saved', SELFTEST);
      quitting = true;
      app.exit(0);
    });
  }
  if (HEADLESS) {
    app.on('web-contents-created', (_e, wc) => wc.on('console-message', (...a) => {
      const d = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : { level: a[1], message: a[2] };
      console.log(`[renderer:${d.level}] ${d.message}`);
    }));
    mainWin.webContents.on('console-message', (...a) => {
      const d = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : { level: a[1], message: a[2] };
      console.log(`[renderer:${d.level}] ${d.message}`);
    });
  }
});

app.on('second-instance', () => showMain());
app.on('before-quit', () => {
  quitting = true;
  try { claude && claude.stop(); } catch { /* ignore */ }
  if (apiServer) { apiServer.stop(); writeApiFile(null); }
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => {
  if (!store || !store.get('minimizeToTray')) app.quit();
});
