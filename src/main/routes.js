'use strict';
// ローカル API のエンドポイント定義。アプリの全機能をここから呼び出せる。
const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');
const clip = require('./clip');
const { ApiError } = require('./api');

const MODES = ['image', 'video', 'live'];
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.webm': 'video/webm', '.md': 'text/markdown; charset=utf-8' };

function wait(promise, ms, onTimeout) {
  let t;
  return Promise.race([promise, new Promise(r => { t = setTimeout(() => r(onTimeout), ms); })]).finally(() => clearTimeout(t));
}

/**
 * @param {object} ctx
 *  store, claude, capture, bridge, info(), apiInfo(), updateSettings(patch), resetSettings(),
 *  windowControl(body), openLogin(), quit(), captureDir(), openFolder(dir)
 */
module.exports = function buildRoutes(ctx) {
  const { store, claude, capture, bridge } = ctx;
  const routes = [];
  const add = (method, p, desc, handler, extra = {}) => routes.push({ method, path: p, desc, handler, ...extra });

  // ---------- ヘルパー ----------
  const modeOf = (b, def = 'image') => {
    const m = b.mode || def;
    if (!MODES.includes(m)) throw new ApiError(400, `mode は ${MODES.join(' / ')} のいずれかです`);
    return m;
  };
  const capOpts = (b) => ({ api: true, delay: b.delay, raw: b.attach === false });
  const regionOf = (b) => {
    const r = b.rect || b;
    if (r.width == null || r.height == null) throw new ApiError(400, 'x, y, width, height（DIP 座標）を指定してください');
    return { displayId: b.displayId, rect: { x: r.x || 0, y: r.y || 0, width: r.width, height: r.height } };
  };
  const imageResult = (res) => {
    if (!res) return { cancelled: true };
    if (res.dataUrl) {
      const m = /^data:([^;]+);base64,(.*)$/s.exec(res.dataUrl);
      const size = nativeImage.createFromDataURL(res.dataUrl).getSize();
      return { image: { mediaType: m[1], base64: m[2], width: size.width, height: size.height }, meta: res.meta };
    }
    return res;
  };
  const rendererCall = (method, params, timeout) => bridge.call(method, params, timeout);
  const attachment = async (id) => {
    const a = await rendererCall('attachments.get', { id });
    if (!a) throw new ApiError(404, '添付が見つかりません: ' + id);
    return a;
  };
  const fileResponse = (p) => {
    if (!p || !fs.existsSync(p)) throw new ApiError(404, 'ファイルが見つかりません');
    return { __raw: true, type: MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', body: fs.readFileSync(p), headers: { 'Content-Disposition': `inline; filename="${encodeURIComponent(path.basename(p))}"` } };
  };
  const toDataUrl = (img, mediaType) => {
    if (typeof img !== 'string') throw new ApiError(400, 'image には base64 文字列か data URL を指定してください');
    return img.startsWith('data:') ? img : `data:${mediaType || 'image/png'};base64,${img}`;
  };
  /** 録画・ライブ監視の対象を解決（target: select | full | last | rect | window） */
  const targetOf = (b) => b.target || (b.windowId ? 'window' : (b.width != null || b.rect ? 'rect' : 'select'));

  // ---------- 基本 ----------
  add('GET', '/api/health', '稼働確認（認証不要）', () => ({ name: 'Capture Claude', version: ctx.info().version }), { auth: false });
  add('GET', '/api', 'API 情報とエンドポイント一覧', () => ({ ...ctx.info(), endpoints: ctx.endpoints() }));
  add('GET', '/api/events', 'Server-Sent Events でリアルタイム通知（claude / status / settings / attachments / message / live / recording など）', null, { sse: true });
  add('GET', '/api/state', 'アプリ全体の状態（応答中か、添付、ライブ監視、録画、許可待ち、設定の要点）', async () => {
    const s = store.get();
    const ui = await rendererCall('state.get');
    return {
      ...ui,
      claude: { busy: claude.busy, running: !!claude.q, sessionId: claude.sessionId },
      recording: capture.recordingStatus(),
      permissions: claude.listPermissions(),
      settings: { cwd: s.cwd, model: s.model, permissionMode: s.permissionMode, effort: s.effort },
    };
  });

  // ---------- キャプチャ ----------
  add('GET', '/api/displays', 'ディスプレイ一覧（id・座標・倍率）', () => ({ displays: capture.listDisplays() }));
  add('GET', '/api/windows', 'キャプチャ可能なウィンドウ一覧（?thumbs=1 でサムネイル付き）', async ({ query }) => ({ windows: await capture.listWindows(query.thumbs === '1' || query.thumbs === 'true') }));
  add('POST', '/api/capture/region', '範囲を画面上で選択してキャプチャ（mode: image|video|live, delay, attach）', async ({ body }) => {
    const mode = modeOf(body);
    const r = await capture.selectRegion(mode, capOpts(body));
    if (mode === 'live') return r ? { region: r } : { cancelled: true };
    return mode === 'video' ? (r || { cancelled: true }) : imageResult(r);
  });
  add('POST', '/api/capture/full', '全画面をキャプチャ（displayId 省略時はカーソルのあるディスプレイ）', async ({ body }) => {
    const mode = modeOf(body);
    const r = await capture.captureFull(mode, { ...capOpts(body), displayId: body.displayId });
    return mode === 'image' ? imageResult(r) : (mode === 'live' ? { region: r } : r);
  });
  add('POST', '/api/capture/repeat', '前回の範囲でもう一度キャプチャ', async ({ body }) => {
    const mode = modeOf(body);
    const r = await capture.captureRepeat(mode, capOpts(body));
    return mode === 'image' ? imageResult(r) : (mode === 'live' ? { region: r } : r);
  });
  add('POST', '/api/capture/rect', '座標を指定してキャプチャ（対話なし）: displayId, x, y, width, height', async ({ body }) => {
    const mode = modeOf(body);
    const r = await capture.captureRect(regionOf(body), mode, capOpts(body));
    return mode === 'image' ? imageResult(r) : (mode === 'live' ? { region: r } : r);
  });
  add('POST', '/api/capture/window', 'ウィンドウをキャプチャ: id（GET /api/windows の id）', async ({ body }) => {
    if (!body.id) throw new ApiError(400, 'id を指定してください');
    const mode = modeOf(body);
    if (mode === 'live') throw new ApiError(400, 'ウィンドウはライブ監視に使えません');
    const r = await capture.captureWindow(body.id, mode, capOpts(body));
    return mode === 'image' ? imageResult(r) : r;
  });
  add('POST', '/api/capture/cancel', '範囲選択中のオーバーレイをキャンセル', () => ({ cancelled: capture.cancelSelection() }));
  add('POST', '/api/capture/clipboard', 'クリップボードの画像を添付', async () => {
    const img = await clip.readImage();
    if (!img) throw new ApiError(404, 'クリップボードに画像がありません');
    return { attachment: await rendererCall('attachments.add', { image: img.toDataURL(), label: 'クリップボード', source: 'paste' }) };
  });

  // ---------- 録画（映像モード） ----------
  const startRecord = async (b) => {
    const opts = { api: true, delay: b.delay };
    const t = targetOf(b);
    let r;
    if (t === 'select') r = await capture.selectRegion('video', opts);
    else if (t === 'full') r = await capture.captureFull('video', { ...opts, displayId: b.displayId });
    else if (t === 'last') r = await capture.captureRepeat('video', opts);
    else if (t === 'window') r = await capture.captureWindow(b.windowId || b.id, 'video', opts);
    else if (t === 'rect') r = await capture.captureRect(regionOf(b), 'video', opts);
    else throw new ApiError(400, 'target は select / full / last / rect / window のいずれかです');
    if (!r) return { cancelled: true };
    return { started: true, ...r };
  };
  const stopRecord = async (b) => {
    if (!capture.isRecording()) throw new ApiError(409, '録画していません');
    const p = capture.recordingPromise;
    capture.stopRecording();
    if (b.wait === false) return { stopping: true };
    const res = await wait(p, Number(b.timeoutMs) || 60000, { timeout: true });
    return res || { cancelled: true };
  };
  add('GET', '/api/record', '録画の状態（経過秒・一時停止・抽出フレーム数）', () => capture.recordingStatus());
  add('POST', '/api/record/start', '録画開始: target = select（画面で選択）| full | last | rect（x,y,width,height）| window（windowId）', async ({ body }) => startRecord(body));
  add('POST', '/api/record/stop', '録画停止して添付（wait=false で待たない）', async ({ body }) => stopRecord(body));
  add('POST', '/api/record/pause', '録画を一時停止', () => { if (!capture.recorderCommand('pause')) throw new ApiError(409, '録画していません'); return {}; });
  add('POST', '/api/record/resume', '録画を再開', () => { if (!capture.recorderCommand('resume')) throw new ApiError(409, '録画していません'); return {}; });
  add('POST', '/api/record/cancel', '録画を破棄', async () => {
    if (!capture.isRecording()) throw new ApiError(409, '録画していません');
    const p = capture.recordingPromise;
    capture.recorderCommand('cancel');
    return (await wait(p, 10000, {})) || {};
  });
  add('POST', '/api/record/clip', '指定秒数だけ録画して添付まで行う（seconds と録画対象）', async ({ body }) => {
    const sec = Math.min(1800, Math.max(1, Number(body.seconds) || 5));
    const started = await startRecord({ target: 'full', ...body });
    if (started.cancelled) return started;
    // 準備（画面ストリーム取得）を待ってから計測開始
    const t0 = Date.now();
    while (capture.isRecording() && !(capture.recState && capture.recState.ready) && Date.now() - t0 < 15000) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, sec * 1000));
    return stopRecord({ timeoutMs: 60000 });
  });

  // ---------- ライブ監視 ----------
  add('GET', '/api/live', 'ライブ監視の状態', () => rendererCall('live.state'));
  add('POST', '/api/live/start', 'ライブ監視を開始: target = select | full | last | rect、interval（秒）、prompt', async ({ body }) => {
    const t = targetOf(body);
    let region;
    if (t === 'select') region = await capture.selectRegion('live', { api: true });
    else if (t === 'full') region = await capture.captureFull('live', { api: true, displayId: body.displayId });
    else if (t === 'last') region = await capture.captureRepeat('live', { api: true });
    else if (t === 'rect') region = await capture.captureRect(regionOf(body), 'live', { api: true });
    else throw new ApiError(400, 'target は select / full / last / rect のいずれかです');
    if (!region) return { cancelled: true };
    return rendererCall('live.start', { region, interval: body.interval, prompt: body.prompt });
  });
  add('POST', '/api/live/stop', 'ライブ監視を停止', () => rendererCall('live.stop'));

  // ---------- 添付 ----------
  add('GET', '/api/attachments', '送信待ちの添付一覧', async () => ({ attachments: await rendererCall('attachments.list') }));
  add('POST', '/api/attachments', '添付を追加: path（ファイル）/ paths / image（base64 か data URL）+ mediaType, label', async ({ body }) => {
    const added = [];
    for (const p of body.paths || (body.path ? [body.path] : [])) {
      if (!fs.existsSync(p)) throw new ApiError(404, 'ファイルが見つかりません: ' + p);
      added.push(await rendererCall('attachments.add', { path: p }));
    }
    if (body.image) added.push(await rendererCall('attachments.add', { image: toDataUrl(body.image, body.mediaType), label: body.label || 'API画像', source: 'api' }));
    if (!added.length) throw new ApiError(400, 'path / paths / image のいずれかを指定してください');
    return { attachments: added };
  });
  add('DELETE', '/api/attachments', '添付をすべて削除', async () => rendererCall('attachments.clear'));
  add('GET', '/api/attachments/:id', '添付の詳細', async ({ params }) => ({ attachment: await attachment(params.id) }));
  add('DELETE', '/api/attachments/:id', '添付を削除', async ({ params }) => rendererCall('attachments.remove', { id: params.id }));
  add('GET', '/api/attachments/:id/file', '添付のファイル本体（画像 / 動画。?frame=N で録画のNフレーム目）', async ({ params, query }) => {
    const a = await attachment(params.id);
    if (a.kind === 'video') {
      if (query.frame) {
        const f = a.frames[Number(query.frame) - 1];
        if (!f) throw new ApiError(404, 'フレームがありません');
        return fileResponse(f.path);
      }
      return fileResponse(a.videoPath);
    }
    return fileResponse(a.path);
  });
  add('POST', '/api/attachments/:id/annotate', '画像に注釈を描き込む: ops = [{type: rect|arrow|pen|text|mosaic|crop, ...}]', async ({ params, body }) => {
    if (!Array.isArray(body.ops) || !body.ops.length) throw new ApiError(400, 'ops（配列）を指定してください');
    return { attachment: await rendererCall('attachments.annotate', { id: params.id, ops: body.ops }) };
  });
  add('POST', '/api/attachments/:id/frames', '録画の送信フレームを選択: on = [1,3,5] | "all" | "none"', async ({ params, body }) => ({ attachment: await rendererCall('attachments.frames', { id: params.id, on: body.on }) }));
  add('POST', '/api/attachments/:id/copy', '添付画像をクリップボードにコピー', async ({ params }) => {
    const a = await attachment(params.id);
    const p = a.kind === 'video' ? (a.frames[0] && a.frames[0].path) : a.path;
    if (!p || a.kind === 'file') throw new ApiError(400, '画像ではありません');
    await clip.writeImage(nativeImage.createFromPath(p));
    return {};
  });
  add('POST', '/api/attachments/:id/edit', '添付画像を編集画面で開く（画面操作）', async ({ params }) => rendererCall('attachments.edit', { id: params.id }));
  add('POST', '/api/annotate', '任意の画像に注釈を描いて返す（添付しない）: image, ops', async ({ body }) => {
    if (!Array.isArray(body.ops)) throw new ApiError(400, 'ops（配列）を指定してください');
    const dataUrl = await rendererCall('annotate.apply', { image: toDataUrl(body.image, body.mediaType), ops: body.ops });
    return imageResult({ dataUrl });
  });

  // ---------- チャット ----------
  add('POST', '/api/chat', 'Claude Code にメッセージを送信: text, template, attachments("pending"|"none"|[id]), images[], files[], wait, timeoutMs', async ({ body }) => {
    const timeoutMs = Math.min(60 * 60 * 1000, Math.max(5000, Number(body.timeoutMs) || 10 * 60 * 1000));
    return rendererCall('chat.send', { ...body, timeoutMs }, timeoutMs + 15000);
  });
  add('POST', '/api/chat/stop', '応答を停止', async () => { await claude.interrupt(); return {}; });
  add('POST', '/api/chat/new', '新しい会話を開始', async () => rendererCall('chat.new'));
  add('GET', '/api/chat', '現在の会話（全メッセージ）', async () => ({ conversation: await rendererCall('chat.get') }));
  add('GET', '/api/chat/last', '直近の Claude の回答', async () => rendererCall('chat.last'));
  add('GET', '/api/chat/export', '現在の会話を Markdown で取得', async () => ({ __raw: true, type: 'text/markdown; charset=utf-8', body: await rendererCall('export.markdown', {}) }));
  add('POST', '/api/chat/export', '現在の会話を Markdown ファイルに保存: path', async ({ body }) => {
    if (!body.path) throw new ApiError(400, 'path を指定してください');
    fs.writeFileSync(body.path, await rendererCall('export.markdown', {}), 'utf8');
    return { path: body.path };
  });
  add('POST', '/api/input', '入力欄に文章を入れる（下書き）: text', async ({ body }) => rendererCall('input.set', { text: body.text || '' }));
  add('GET', '/api/permissions', 'ツール実行の許可待ち一覧', () => ({ permissions: claude.listPermissions() }));
  add('POST', '/api/permissions/:id', '許可待ちに回答: decision = allow | always | deny', ({ params, body }) => {
    if (!['allow', 'always', 'deny'].includes(body.decision)) throw new ApiError(400, 'decision は allow / always / deny のいずれかです');
    if (!claude.respondPermission(params.id, body.decision)) throw new ApiError(404, '許可待ちが見つかりません: ' + params.id);
    return {};
  });

  // ---------- テンプレート ----------
  add('GET', '/api/templates', 'プロンプトテンプレート一覧', () => ({ templates: store.get('templates') || [] }));
  add('PUT', '/api/templates', 'テンプレートを置き換え: templates = [{name, prompt}]', ({ body }) => {
    if (!Array.isArray(body.templates) || body.templates.some(t => !t || !t.name || !t.prompt)) throw new ApiError(400, 'templates は [{name, prompt}] の配列です');
    return { templates: ctx.updateSettings({ templates: body.templates.map(t => ({ name: String(t.name), prompt: String(t.prompt) })) }).templates };
  });

  // ---------- 履歴 ----------
  add('GET', '/api/history', '会話履歴の一覧（?q= で検索）', ({ query }) => {
    const q = (query.q || '').toLowerCase();
    const list = store.listHistory().filter(c => !q || [c.title, c.search, c.cwd].some(x => (x || '').toLowerCase().includes(q)));
    return { history: list.map(({ search, ...c }) => c) };
  });
  add('GET', '/api/history/:id', '保存された会話の全内容', ({ params }) => {
    const c = store.loadHistory(params.id);
    if (!c) throw new ApiError(404, '履歴が見つかりません');
    return { conversation: c };
  });
  add('GET', '/api/history/:id/export', '保存された会話を Markdown で取得', async ({ params }) => {
    if (!store.loadHistory(params.id)) throw new ApiError(404, '履歴が見つかりません');
    return { __raw: true, type: 'text/markdown; charset=utf-8', body: await rendererCall('export.markdown', { id: params.id }) };
  });
  add('POST', '/api/history/:id/open', '保存された会話を開いて再開', async ({ params }) => rendererCall('history.open', { id: params.id }));
  add('DELETE', '/api/history/:id', '履歴を削除', ({ params }) => {
    if (!store.deleteHistory(params.id)) throw new ApiError(404, '履歴が見つかりません');
    return {};
  });

  // ---------- 設定 ----------
  const redact = (s) => { const { apiToken, ...rest } = s; return rest; };
  add('GET', '/api/settings', 'すべての設定（トークンを除く）', () => ({ settings: redact(store.get()) }));
  add('PATCH', '/api/settings', '設定を変更（キーは GET /api/settings を参照）', ({ body }) => {
    const known = Object.keys(store.get());
    const bad = Object.keys(body).filter(k => !known.includes(k) || k === 'apiToken');
    if (bad.length) throw new ApiError(400, '変更できないキー: ' + bad.join(', '));
    if (body.cwd) throw new ApiError(400, '作業フォルダは POST /api/cwd で変更してください');
    return { settings: redact(ctx.updateSettings(body)) };
  });
  add('POST', '/api/settings/reset', '設定を初期化', () => ({ settings: redact(ctx.resetSettings()) }));
  add('POST', '/api/mode', 'キャプチャモードを切り替え: mode = image | video | live', async ({ body }) => rendererCall('mode.set', { mode: modeOf(body) }));
  add('POST', '/api/cwd', '作業フォルダを変更（会話はリセット）: path', async ({ body }) => {
    if (!body.path) throw new ApiError(400, 'path を指定してください');
    let st;
    try { st = fs.statSync(body.path); } catch { throw new ApiError(404, 'フォルダが見つかりません'); }
    if (!st.isDirectory()) throw new ApiError(400, 'フォルダを指定してください');
    return rendererCall('cwd.set', { path: path.resolve(body.path) });
  });

  // ---------- アプリ / ウィンドウ ----------
  add('POST', '/api/window', 'ウィンドウ操作: action = show|hide|toggle|focus|minimize、compact, alwaysOnTop, bounds', ({ body }) => ctx.windowControl(body));
  add('POST', '/api/ui/open', '画面を開く: panel = settings | history | shortcuts | windows', async ({ body }) => rendererCall('ui.open', { panel: body.panel }));
  add('POST', '/api/ui/toast', '画面に通知を表示: message, type = info|ok|error', async ({ body }) => rendererCall('ui.toast', { message: String(body.message || ''), type: body.type }));
  add('POST', '/api/login', 'ターミナルで Claude Code のログインを開く', () => ({ executable: ctx.openLogin() }));
  add('POST', '/api/files/open', 'フォルダをエクスプローラーで開く: target = captures | cwd | userData | フォルダのパス', async ({ body }) => {
    const t = body.target || 'captures';
    const dir = t === 'captures' ? ctx.captureDir() : t === 'cwd' ? store.get('cwd') : t === 'userData' ? ctx.info().userData : t;
    let st;
    try { st = fs.statSync(dir); } catch { throw new ApiError(404, 'フォルダが見つかりません'); }
    if (!st.isDirectory()) throw new ApiError(400, 'フォルダのみ開けます');
    await ctx.openFolder(dir);
    return { path: dir };
  });
  add('POST', '/api/app/quit', 'アプリを終了', () => { setTimeout(() => ctx.quit(), 200); return {}; });

  return routes;
};
