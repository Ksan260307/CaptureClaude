'use strict';
/* Capture Claude - メイン UI */

// `api` は preload の contextBridge が window.api として公開している
const MAX_IMAGES = 20;

const state = {
  settings: null,
  conv: null,
  attachments: [],
  mode: 'image',
  busy: false,
  interrupted: false,
  cur: null, // 応答中のアシスタント項目
  totalCost: 0,
  live: { active: false, region: null, timer: null, prevSig: null, inflight: false, sent: 0, lastCheck: 0 },
  recording: false,
  inputHistory: [],
  histIdx: -1,
  historyCache: [],
};

// ====================================================================== 初期化
async function init() {
  hydrateIcons();
  state.settings = await api.settings.get();
  try { state.inputHistory = JSON.parse(localStorage.getItem('inputHistory') || '[]'); } catch { state.inputHistory = []; }
  state.mode = localStorage.getItem('mode') || 'image';
  applySettings();
  newConversation(false);
  bindUi();
  bindEvents();
  setMode(state.mode);
  autosize();
  $('#input').focus();
  api.bridge.ready(); // ローカル API からの呼び出しを受け付け開始
}

function applySettings() {
  const s = state.settings;
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = s.theme === 'system' ? (dark ? 'dark' : 'light') : s.theme;
  document.documentElement.style.setProperty('--fs', (s.fontSize || 14) + 'px');
  document.body.classList.toggle('compact', !!s.compact);
  $('#input').placeholder = s.compact ? 'メッセージを入力…' : 'メッセージを入力（Enter で送信 / Shift+Enter で改行）';
  $('#pinBtn').classList.toggle('on', !!s.alwaysOnTop);
  $('#compactBtn').classList.toggle('on', !!s.compact);
  $('#cwdLabel').textContent = shortPath(s.cwd, 46);
  $('#cwdBtn').title = '作業フォルダ: ' + s.cwd;
  $('#delaySel').value = String(s.captureDelay || 0);
  $('#permSel').value = s.permissionMode || 'default';
  renderModelSelect();
  renderTemplates();
  const sc = s.shortcuts || {};
  $$('.quick-card small')[0].textContent = accelLabel(sc.region);
  $$('.quick-card small')[1].textContent = accelLabel(sc.video);
}

function accelLabel(a) { return (a || '').replace('CommandOrControl', 'Ctrl').replace(/\+/g, '+'); }

async function updateSettings(patch) {
  state.settings = await api.settings.set(patch);
  applySettings();
  return state.settings;
}

function renderModelSelect() {
  const sel = $('#modelSel');
  const s = state.settings;
  const known = (s.knownModels && s.knownModels.length) ? s.knownModels : [
    { value: 'opus', displayName: 'Opus' }, { value: 'sonnet', displayName: 'Sonnet' }, { value: 'haiku', displayName: 'Haiku' },
  ];
  const opts = [{ value: '', displayName: 'モデル: 既定' }, ...known.filter(m => m.value && m.value !== 'default')];
  if (s.model && !opts.some(o => o.value === s.model)) opts.push({ value: s.model, displayName: s.model });
  sel.innerHTML = '';
  for (const o of opts) sel.append(h('option', { value: o.value, text: o.displayName || o.value }));
  sel.value = s.model || '';
}

// ====================================================================== UI バインド
function bindUi() {
  $('#newChatBtn').onclick = () => newConversation(true);
  $('#historyBtn').onclick = () => toggleHistory();
  $('#historyClose').onclick = () => toggleHistory(false);
  $('#backdrop').onclick = () => toggleHistory(false);
  $('#historySearch').oninput = () => renderHistoryList();
  $('#exportBtn').onclick = exportConversation;
  $('#pinBtn').onclick = () => updateSettings({ alwaysOnTop: !state.settings.alwaysOnTop });
  $('#compactBtn').onclick = () => updateSettings({ compact: !state.settings.compact });
  $('#settingsBtn').onclick = openSettings;
  $('#helpBtn').onclick = openShortcuts;
  $('#cwdBtn').onclick = (e) => { e.stopPropagation(); toggleCwdMenu(); };
  document.addEventListener('click', (e) => { if (!e.target.closest('#cwdMenu')) $('#cwdMenu').classList.add('hidden'); });

  $$('#modeSeg button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  $('#capRegion').onclick = () => doCapture('region');
  $('#capFull').onclick = () => doCapture('full');
  $('#capWindow').onclick = () => doCapture('window');
  $('#capRepeat').onclick = () => doCapture('repeat');
  $('#delaySel').onchange = (e) => updateSettings({ captureDelay: Number(e.target.value) });
  $('#liveStop').onclick = stopLive;
  $('#recStop').onclick = () => api.capture.stopRecord();
  $$('.quick-card').forEach(b => b.onclick = () => { setMode(b.dataset.quick); doCapture('region'); });

  $('#modelSel').onchange = (e) => updateSettings({ model: e.target.value });
  $('#permSel').onchange = (e) => {
    const v = e.target.value;
    if (v === 'bypassPermissions') toast('すべてのツール実行が確認なしで許可されます。信頼できるフォルダでのみ使用してください。', 'error', 5000);
    updateSettings({ permissionMode: v });
  };

  const input = $('#input');
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', onInputKey);
  $('#sendBtn').onclick = () => sendFromInput();
  $('#stopBtn').onclick = interrupt;
  $('#attachBtn').onclick = async () => {
    const files = await api.dialog.pickFiles();
    for (const p of files) await addFilePath(p);
  };

  // 貼り付け
  document.addEventListener('paste', async (e) => {
    const items = Array.from(e.clipboardData ? e.clipboardData.items : []);
    const imgs = items.filter(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (!imgs.length) return;
    e.preventDefault();
    for (const it of imgs) {
      const f = it.getAsFile();
      if (f) await addImageAttachment(await fileToDataUrl(f), { source: 'paste', label: '貼り付け画像' });
    }
  });

  // ドラッグ&ドロップ
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('#dropZone').classList.remove('hidden'); } });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#dropZone').classList.add('hidden'); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0; $('#dropZone').classList.add('hidden');
    for (const f of Array.from(e.dataTransfer.files || [])) {
      const p = api.files.pathFor(f);
      if (f.type.startsWith('image/')) await addImageAttachment(await fileToDataUrl(f), { source: 'drop', label: f.name, origPath: p });
      else if (p) await addFilePath(p);
    }
  });

  document.addEventListener('keydown', onGlobalKey);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applySettings);
  $('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') Modal.close(); });
}

function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'); }

function bindEvents() {
  api.claude.onEvent(onClaudeEvent);
  // キャプチャ結果・録画結果・ローカル API からの呼び出しは bridge 経由で届く（api-bridge.js）
  api.bridge.onCall(handleBridgeCall);
  api.app.onStatus((st) => {
    if (st.type === 'error') { toast(st.message, 'error', 5000); }
    else if (st.type === 'recording') {
      state.recording = st.active;
      $('#recBox').classList.toggle('hidden', !st.active);
      setStatus(st.active ? '録画中…' : null);
    }
  });
  api.settings.onChanged((s) => { state.settings = s; applySettings(); });
}

// ====================================================================== 作業フォルダ
function toggleCwdMenu() {
  const menu = $('#cwdMenu');
  if (!menu.classList.contains('hidden')) { menu.classList.add('hidden'); return; }
  const s = state.settings;
  const r = $('#cwdBtn').getBoundingClientRect();
  menu.style.left = Math.max(8, r.left) + 'px';
  menu.style.top = (r.bottom + 6) + 'px';
  menu.innerHTML = '';
  menu.append(h('div', { class: 'menu-label', text: '現在の作業フォルダ' }));
  menu.append(h('div', { class: 'menu-item', style: { cursor: 'default' } }, h('span', { class: 'p', text: s.cwd })));
  menu.append(h('div', { class: 'menu-sep' }));
  menu.append(h('button', { class: 'menu-item', html: icon('folder') + '<span>フォルダを選択…</span>', onclick: async () => { menu.classList.add('hidden'); const p = await api.dialog.pickFolder(s.cwd); if (p) changeCwd(p); } }));
  menu.append(h('button', { class: 'menu-item', html: icon('external') + '<span>エクスプローラーで開く</span>', onclick: () => { menu.classList.add('hidden'); api.files.openPath(s.cwd); } }));
  const recent = (s.recentCwds || []).filter(p => p !== s.cwd);
  if (recent.length) {
    menu.append(h('div', { class: 'menu-sep' }));
    menu.append(h('div', { class: 'menu-label', text: '最近使ったフォルダ' }));
    for (const p of recent) menu.append(h('button', { class: 'menu-item', title: p, onclick: () => { menu.classList.add('hidden'); changeCwd(p); } }, h('span', { html: icon('history') }), h('span', { class: 'p', text: p })));
  }
  menu.classList.remove('hidden');
}

async function changeCwd(p) {
  if (p === state.settings.cwd) return true;
  if (state.busy) { toast('応答中はフォルダを変更できません', 'error'); return false; }
  const recent = [p, ...(state.settings.recentCwds || []).filter(x => x !== p)].slice(0, 8);
  await updateSettings({ cwd: p, recentCwds: recent });
  if (state.conv.items.length) { newConversation(false); toast('作業フォルダを変更し、新しい会話を開始しました'); }
  else await api.claude.reset();
  return true;
}

// ====================================================================== モード / キャプチャ
function setMode(mode) {
  if (!['image', 'video', 'live'].includes(mode)) mode = 'image';
  state.mode = mode;
  localStorage.setItem('mode', mode);
  $$('#modeSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  const verb = { image: 'キャプチャ', video: '録画', live: '監視' }[mode];
  $('#capRegion').title = `範囲を指定して${verb}`;
  $('#capFull').title = `全画面を${verb}`;
  $('#capWindow').title = `ウィンドウを選んで${verb}`;
  $('#capRepeat').title = `前回の範囲で${verb}`;
  $('#capWindow').disabled = mode === 'live';
  api.bridge.emit('mode', { mode });
}

async function doCapture(kind) {
  if (state.recording) { toast('録画中です。停止してから操作してください', 'error'); return; }
  const mode = state.mode;
  if (mode === 'live') {
    if (state.live.active) stopLive();
    let region = null;
    if (kind === 'region') region = await api.capture.region('live');
    else if (kind === 'full') region = await api.capture.full('live');
    else if (kind === 'repeat') region = await api.capture.repeat('live');
    if (region) startLive(region);
    return;
  }
  if (kind === 'region') api.capture.region(mode);
  else if (kind === 'full') api.capture.full(mode);
  else if (kind === 'repeat') {
    if (!state.settings.lastRegion) toast('前回の範囲がありません。範囲を選択してください');
    api.capture.repeat(mode);
  } else if (kind === 'window') openWindowPicker(mode);
}

async function openWindowPicker(mode) {
  const grid = h('div', { class: 'win-grid' }, h('div', { class: 'muted', text: '読み込み中…' }));
  Modal.open(h('div', {}, Modal.head(mode === 'video' ? '録画するウィンドウを選択' : 'キャプチャするウィンドウを選択'), h('div', { class: 'modal-body' }, grid)), { wide: false });
  $('#modalCard').style.width = 'min(980px, 100%)';
  try {
    const wins = await api.capture.listWindows();
    grid.innerHTML = '';
    if (!wins.length) grid.append(h('div', { class: 'muted', text: 'キャプチャできるウィンドウが見つかりません' }));
    for (const w of wins) {
      grid.append(h('button', { class: 'win-item', title: w.name, onclick: () => { Modal.close(); api.capture.window(w.id, mode); } },
        w.thumb ? h('img', { class: 'th', src: w.thumb }) : h('div', { class: 'th' }),
        h('div', { class: 'wn' }, w.icon ? h('img', { src: w.icon }) : null, h('span', { text: w.name }))));
    }
  } catch (e) { grid.innerHTML = ''; grid.append(h('div', { class: 'err-box', text: e.message })); }
}

// ====================================================================== 添付
/** 画像を設定に従って縮小・保存し、添付オブジェクトを作る（一覧には追加しない） */
async function makeImageAttachment(dataUrl, { source = 'capture', label = '画像', origPath = null } = {}) {
  const s = state.settings;
  const norm = await normalizeImage(dataUrl, { maxSize: s.imageMaxSize, format: s.imageFormat, quality: s.jpegQuality });
  const saved = await api.files.saveImage(norm.dataUrl, source === 'paste' ? 'paste' : source === 'api' ? 'api' : 'capture');
  return { id: uid('a'), kind: 'image', dataUrl: norm.dataUrl, path: saved.path, url: saved.url, w: norm.w, h: norm.h, label, origPath };
}

async function addImageAttachment(dataUrl, { source = 'capture', label = '画像', fromCapture = false, origPath = null, quiet = false } = {}) {
  try {
    const att = await makeImageAttachment(dataUrl, { source, label, origPath });
    state.attachments.push(att);
    renderAttachments();
    if (fromCapture) toast(`${label}を添付しました（${att.w}×${att.h}）`, 'ok', 1800);
    if (fromCapture && state.settings.openEditorAfterCapture) editAttachment(att);
    if (!quiet) $('#input').focus();
    return att;
  } catch (e) {
    toast('画像を追加できません: ' + e.message, 'error');
    if (quiet) throw e;
    return null;
  }
}

function addVideoAttachment(v) {
  if (!v.frames || !v.frames.length) { toast('フレームを抽出できませんでした', 'error'); throw apiError(422, 'フレームを抽出できませんでした'); }
  const att = { id: uid('v'), kind: 'video', videoPath: v.videoPath, videoUrl: v.videoUrl, duration: v.duration, width: v.width, height: v.height, frames: v.frames.map(f => ({ ...f, on: true })), totalSampled: v.totalSampled };
  state.attachments.push(att);
  renderAttachments();
  toast(`録画（${v.duration}秒）から ${v.frames.length} フレームを添付しました`, 'ok');
  $('#input').focus();
  return att;
}

async function addFilePath(p, opts = {}) {
  const ext = (p.split('.').pop() || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) {
    const dataUrl = await api.fs.readImageFile(p);
    if (dataUrl) return addImageAttachment(dataUrl, { source: 'file', label: p.split(/[\\/]/).pop(), origPath: p, quiet: opts.quiet });
  }
  const att = { id: uid('f'), kind: 'file', path: p, name: p.split(/[\\/]/).pop() };
  state.attachments.push(att);
  renderAttachments();
  return att;
}

/** API・イベント用の添付情報（画像データ本体は含めない） */
function summarizeAttachment(a) {
  if (!a) return null;
  if (a.kind === 'image') return { id: a.id, kind: 'image', label: a.label, width: a.w, height: a.h, path: a.path };
  if (a.kind === 'video') {
    return {
      id: a.id, kind: 'video', duration: a.duration, width: a.width, height: a.height, videoPath: a.videoPath,
      frames: a.frames.map((f, i) => ({ index: i + 1, t: f.t, on: f.on !== false, path: f.path })),
    };
  }
  return { id: a.id, kind: 'file', name: a.name, path: a.path };
}

let attEmitTimer = 0;
function renderAttachments() {
  clearTimeout(attEmitTimer);
  attEmitTimer = setTimeout(() => api.bridge.emit('attachments', { attachments: state.attachments.map(summarizeAttachment) }), 50);
  const box = $('#attachments');
  box.innerHTML = '';
  for (const a of state.attachments) {
    const rm = h('button', { class: 'rm', html: icon('x'), title: '削除', onclick: (e) => { e.stopPropagation(); removeAttachment(a.id); } });
    if (a.kind === 'image') {
      box.append(h('div', { class: 'att', title: `${a.label}（クリックで編集）`, onclick: () => editAttachment(a) },
        h('img', { src: a.dataUrl }), h('div', { class: 'edit-hint', html: icon('pencil') }), rm));
    } else if (a.kind === 'video') {
      const on = a.frames.filter(f => f.on).length;
      box.append(h('div', { class: 'att', title: '録画（クリックでプレビュー・フレーム選択）', onclick: () => previewVideo(a) },
        h('img', { src: a.frames[0].dataUrl || a.frames[0].url }), h('span', { class: 'badge', html: icon('play') + `${a.duration}s · ${on}枚` }), rm));
    } else {
      box.append(h('div', { class: 'att file', title: a.path }, h('span', { html: icon('file') }), h('span', { text: a.name }), rm));
    }
  }
}

function removeAttachment(id) {
  state.attachments = state.attachments.filter(a => a.id !== id);
  renderAttachments();
}

function editAttachment(att) {
  openImageEditor(att.dataUrl, {
    title: `画像を編集 - ${att.label}`,
    onSave: async (url) => {
      const s = state.settings;
      const norm = await normalizeImage(url, { maxSize: s.imageMaxSize, format: s.imageFormat, quality: s.jpegQuality });
      const saved = await api.files.saveImage(norm.dataUrl, 'edited');
      Object.assign(att, { dataUrl: norm.dataUrl, path: saved.path, url: saved.url, w: norm.w, h: norm.h });
      renderAttachments();
    },
  });
}

function previewVideo(att) {
  const frames = h('div', { class: 'frames' });
  const renderFrames = () => {
    frames.innerHTML = '';
    att.frames.forEach((f) => {
      frames.append(h('div', { class: 'frame' + (f.on ? '' : ' off'), title: 'クリックで送信対象を切り替え', onclick: () => { f.on = !f.on; renderFrames(); renderAttachments(); } },
        h('img', { src: f.dataUrl || f.url }), h('span', { text: `${f.t}s` })));
    });
  };
  renderFrames();
  const body = h('div', { class: 'modal-body' },
    att.videoUrl ? h('video', { class: 'preview-video', src: att.videoUrl, controls: true }) : null,
    h('p', { class: 'muted small', text: `${att.duration}秒 · ${att.width}×${att.height} · 変化検出で ${att.totalSampled || att.frames.length} 枚から ${att.frames.length} 枚を抽出。クリックで送信するフレームを選べます。` }),
    frames);
  const foot = h('div', { class: 'modal-foot' },
    att.videoPath ? h('button', { class: 'btn', html: icon('folder') + 'フォルダで表示', onclick: () => api.files.showItem(att.videoPath) }) : null,
    att.videoPath ? h('button', { class: 'btn', html: icon('external') + '動画を開く', onclick: () => api.files.openPath(att.videoPath) }) : null,
    h('button', { class: 'btn primary', text: '閉じる', onclick: () => Modal.close() }));
  Modal.open(h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, maxHeight: 'calc(100vh - 40px)' } }, Modal.head('録画プレビュー'), body, foot));
  $('#modalCard').style.width = 'min(900px, 100%)';
}

// ====================================================================== テンプレート
function renderTemplates() {
  const box = $('#templates');
  box.innerHTML = '';
  for (const t of state.settings.templates || []) {
    box.append(h('button', {
      class: 'tpl', text: t.name, title: `${t.prompt}\n\nクリック: 入力欄に挿入 / Shift+クリック: すぐに送信`,
      onclick: (e) => {
        if (e.shiftKey) { sendMessage(t.prompt, state.attachments.slice(), { clearAttachments: true }); return; }
        const input = $('#input');
        input.value = input.value.trim() ? input.value.replace(/\s*$/, '\n') + t.prompt : t.prompt;
        autosize(); input.focus();
      },
    }));
  }
}

// ====================================================================== 入力
function autosize() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(220, t.scrollHeight) + 'px';
}

function onInputKey(e) {
  const t = e.target;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendFromInput(); return; }
  if (e.key === 'ArrowUp' && !e.isComposing && (t.value === '' || state.histIdx >= 0) && t.selectionStart === 0) {
    if (!state.inputHistory.length) return;
    e.preventDefault();
    state.histIdx = Math.min(state.inputHistory.length - 1, state.histIdx + 1);
    t.value = state.inputHistory[state.histIdx]; autosize();
  } else if (e.key === 'ArrowDown' && state.histIdx >= 0 && t.selectionEnd === t.value.length) {
    e.preventDefault();
    state.histIdx--;
    t.value = state.histIdx >= 0 ? state.inputHistory[state.histIdx] : ''; autosize();
  }
}

function pushInputHistory(text) {
  if (!text) return;
  state.inputHistory = [text, ...state.inputHistory.filter(x => x !== text)].slice(0, 50);
  state.histIdx = -1;
  try { localStorage.setItem('inputHistory', JSON.stringify(state.inputHistory)); } catch { /* ignore */ }
}

function onGlobalKey(e) {
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (e.key === 'Escape') {
    if (Modal.isOpen()) { Modal.close(); e.preventDefault(); return; }
    if (!$('#historyPanel').classList.contains('hidden')) { toggleHistory(false); return; }
    if (!$('#cwdMenu').classList.contains('hidden')) { $('#cwdMenu').classList.add('hidden'); return; }
    if (state.busy) { interrupt(); return; }
    return;
  }
  if (Modal.isOpen()) return;
  if (e.key === 'F1') { e.preventDefault(); openShortcuts(); return; }
  if (ctrl && !e.shiftKey && !e.altKey) {
    const actions = {
      n: () => newConversation(true), h: () => toggleHistory(), ',': openSettings, e: exportConversation,
      '1': () => doCapture('region'), '2': () => doCapture('full'), '3': () => doCapture('window'), '4': () => doCapture('repeat'),
      '=': () => updateSettings({ fontSize: Math.min(22, (state.settings.fontSize || 14) + 1) }),
      '+': () => updateSettings({ fontSize: Math.min(22, (state.settings.fontSize || 14) + 1) }),
      '-': () => updateSettings({ fontSize: Math.max(11, (state.settings.fontSize || 14) - 1) }),
      '0': () => updateSettings({ fontSize: 14 }),
      l: () => $('#input').focus(),
    };
    if (actions[k]) { e.preventDefault(); actions[k](); }
  }
  if (e.altKey && !ctrl) {
    const m = { i: 'image', v: 'video', l: 'live' }[k];
    if (m) { e.preventDefault(); setMode(m); }
  }
}

// ====================================================================== 会話
function newConversation(resetClaude = true) {
  if (resetClaude && state.busy) { toast('応答中です。停止してから新しい会話を始めてください', 'error'); return false; }
  state.conv = { id: uid('c'), title: '新しい会話', createdAt: Date.now(), updatedAt: Date.now(), cwd: state.settings.cwd, sessionId: null, items: [] };
  state.cur = null;
  state.totalCost = 0;
  $('#messages').innerHTML = '';
  $('#empty').classList.remove('hidden');
  $('#costText').textContent = '';
  api.claude.reset();
  setStatus(null);
  $('#input').focus();
  api.bridge.emit('conversation', { id: state.conv.id, title: state.conv.title, new: true });
  return true;
}

function sendFromInput() {
  const text = $('#input').value.trim();
  if (!text && !state.attachments.length) return;
  sendMessage(text, state.attachments.slice(), { clearInput: true, clearAttachments: true });
}

function defaultPrompt(atts) {
  if (atts.some(a => a.kind === 'video')) return 'この画面録画の内容を説明してください。';
  if (atts.some(a => a.kind === 'image')) return 'この画像の内容を説明してください。';
  return '';
}

function buildContent(text, atts) {
  const content = [];
  const notes = [];
  let images = 0;
  for (const a of atts) {
    if (a.kind === 'image') {
      const d = splitDataUrl(a.dataUrl);
      if (!d) continue;
      content.push({ type: 'image', source: { type: 'base64', media_type: d.mediaType, data: d.data } });
      images++;
      notes.push(`画像: ${a.path}`);
    } else if (a.kind === 'video') {
      const frames = a.frames.filter(f => f.on);
      content.push({ type: 'text', text: `以下は画面録画（${a.duration}秒、${a.width}×${a.height}）から時系列で抽出した ${frames.length} 枚のフレームです。${a.videoPath ? `動画ファイル: ${a.videoPath}` : ''}` });
      frames.forEach((f, i) => {
        const d = splitDataUrl(f.dataUrl);
        if (!d) return;
        content.push({ type: 'text', text: `[フレーム ${i + 1}/${frames.length} ・ ${f.t}秒]` });
        content.push({ type: 'image', source: { type: 'base64', media_type: d.mediaType, data: d.data } });
        images++;
      });
    } else if (a.kind === 'file') {
      notes.push(`ファイル: ${a.path}`);
    }
  }
  let body = text;
  const files = atts.filter(a => a.kind === 'file');
  if (files.length) body += `\n\n添付ファイル（必要に応じて読み込んでください）:\n${files.map(f => '- ' + f.path).join('\n')}`;
  const imgPaths = atts.filter(a => a.kind === 'image').map(a => a.path);
  if (imgPaths.length) body += `\n\n（参考: 添付画像の保存先 ${imgPaths.join(', ')}。画像の内容は上に添付済みなので、ファイルとして必要な場合のみ参照してください）`;
  content.push({ type: 'text', text: body });
  return { content, images };
}

function serializeAttachments(atts) {
  return atts.map(a => {
    if (a.kind === 'image') return { kind: 'image', path: a.path, url: a.url, w: a.w, h: a.h, label: a.label };
    if (a.kind === 'video') return { kind: 'video', videoPath: a.videoPath, videoUrl: a.videoUrl, duration: a.duration, width: a.width, height: a.height, frames: a.frames.filter(f => f.on).map(f => ({ path: f.path, url: f.url, t: f.t })) };
    return { kind: 'file', path: a.path, name: a.name };
  });
}

/** 送信する。成功時は応答を受け取るアシスタント項目を返す（onStart は送信直前に呼ばれる） */
async function sendMessage(text, atts, { clearInput = false, clearAttachments = false, auto = false, onStart = null } = {}) {
  if (state.busy) { toast('応答中です。完了を待つか Esc で停止してください', 'error'); return false; }
  text = (text || '').trim() || defaultPrompt(atts);
  if (!text) return false;
  const { content, images } = buildContent(text, atts);
  if (images > MAX_IMAGES) { toast(`画像は1回に${MAX_IMAGES}枚までです（現在 ${images} 枚）。録画プレビューでフレームを減らしてください`, 'error', 5000); return false; }

  if (clearInput) { pushInputHistory($('#input').value.trim()); $('#input').value = ''; autosize(); }
  if (clearAttachments) { state.attachments = []; renderAttachments(); }

  const item = { role: 'user', text, attachments: serializeAttachments(atts), ts: Date.now(), auto };
  addItem(item);
  if (state.conv.title === '新しい会話') state.conv.title = (auto ? '[ライブ] ' : '') + text.replace(/\s+/g, ' ').slice(0, 40);
  state.conv.cwd = state.settings.cwd;
  saveConversation();

  setBusy(true);
  state.interrupted = false;
  startAssistant();
  const assistant = state.cur.item;
  if (onStart) onStart(assistant);
  try {
    await api.claude.send(content);
  } catch (e) {
    finishAssistant();
    addItem({ role: 'error', text: '送信に失敗しました: ' + e.message });
    setBusy(false);
    settleWaiters({ error: '送信に失敗しました: ' + e.message });
  }
  return assistant;
}

function addItem(item) {
  state.conv.items.push(item);
  $('#empty').classList.add('hidden');
  const el = renderItem(item);
  $('#messages').append(el);
  scrollToBottom(true);
  api.bridge.emit('message', serializeItem(item));
  return el;
}

function renderItem(item) {
  if (item.role === 'user') return renderUserItem(item);
  if (item.role === 'assistant') return renderAssistantItem(item);
  if (item.role === 'meta') return renderMeta(item);
  if (item.role === 'error') return renderError(item);
  return h('div');
}

function renderUserItem(item) {
  const media = h('div', { class: 'media' });
  for (const a of item.attachments || []) {
    if (a.kind === 'image') media.append(h('img', { src: a.url, title: a.label || '', onclick: () => openLightbox(a) }));
    else if (a.kind === 'video') {
      const first = a.frames && a.frames[0];
      media.append(h('div', { class: 'vid', onclick: () => previewVideo({ ...a, frames: (a.frames || []).map(f => ({ ...f, on: true })), totalSampled: (a.frames || []).length }) },
        first ? h('img', { src: first.url }) : null, h('span', { class: 'badge', html: icon('play') + `${a.duration}s · ${(a.frames || []).length}枚` })));
    } else media.append(h('span', { class: 'filechip', title: a.path, html: icon('file') + escapeHtml(a.name || a.path) }));
  }
  const actions = h('div', { class: 'actions' },
    h('button', { html: icon('copy') + 'コピー', onclick: () => { api.clipboard.writeText(item.text); toast('コピーしました', 'ok', 1200); } }),
    h('button', { html: icon('pencil') + '編集して再送', onclick: () => restoreToInput(item) }));
  return h('div', { class: 'msg user' }, media.childNodes.length ? media : null, h('div', { class: 'bubble', text: item.text }), actions);
}

async function restoreToInput(item) {
  $('#input').value = item.text; autosize(); $('#input').focus();
  for (const a of item.attachments || []) {
    if (a.kind === 'image') {
      const dataUrl = await api.fs.readImageFile(a.path).catch(() => null);
      if (dataUrl) state.attachments.push({ id: uid('a'), kind: 'image', dataUrl, path: a.path, url: a.url, w: a.w, h: a.h, label: a.label || '画像' });
    } else if (a.kind === 'video') {
      const frames = [];
      for (const f of a.frames || []) { const d = await api.fs.readImageFile(f.path).catch(() => null); if (d) frames.push({ ...f, dataUrl: d, on: true }); }
      if (frames.length) state.attachments.push({ id: uid('v'), kind: 'video', videoPath: a.videoPath, videoUrl: a.videoUrl, duration: a.duration, width: a.width, height: a.height, frames, totalSampled: frames.length });
    } else if (a.kind === 'file') state.attachments.push({ id: uid('f'), kind: 'file', path: a.path, name: a.name });
  }
  renderAttachments();
}

function renderAssistantItem(item) {
  const content = h('div', { class: 'content' });
  const el = h('div', { class: 'msg assistant' }, content);
  for (const b of item.blocks) content.append(renderBlock(b));
  const text = () => item.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
  el.append(h('div', { class: 'actions' }, h('button', { html: icon('copy') + 'コピー', onclick: () => { api.clipboard.writeText(text()); toast('コピーしました', 'ok', 1200); } })));
  return el;
}

function renderBlock(b) {
  if (b.type === 'text') {
    const el = h('div', { class: 'md' });
    el.innerHTML = renderMarkdown(b.text);
    enhanceMarkdown(el);
    b.el = el;
    return el;
  }
  if (b.type === 'tool') return renderTool(b);
  if (b.type === 'perm') return renderPermission(b);
  return h('div');
}

function toolBrief(name, input) {
  input = input || {};
  const v = input.command || input.file_path || input.notebook_path || input.pattern || input.url || input.query || input.description || input.prompt || input.path;
  if (name === 'TodoWrite' && Array.isArray(input.todos)) return `${input.todos.length} 件のタスク`;
  if (v) return String(v).split('\n')[0].slice(0, 160);
  const s = JSON.stringify(input);
  return s.length > 2 ? s.slice(0, 160) : '';
}

function renderTool(b) {
  const det = h('details', { class: 'tool-card' + (b.parent ? ' sub' : '') + (b.result != null ? (b.isError ? ' error' : ' done') : '') });
  det.append(h('summary', {}, h('span', { class: 'tstate' }), h('span', { html: icon('tool') }), h('span', { class: 'tname', text: b.name }), h('span', { class: 'tbrief', text: toolBrief(b.name, b.input) })));
  det.append(h('div', { class: 'sect', text: '入力' }), h('pre', { text: JSON.stringify(b.input, null, 2) }));
  if (b.result != null) det.append(h('div', { class: 'sect', text: b.isError ? 'エラー' : '結果' }), h('pre', { class: b.isError ? 'err' : '', text: b.result || '(出力なし)' }));
  b.el = det;
  return det;
}

function permPreview(b) {
  const i = b.input || {};
  if (b.toolName === 'Bash') return (i.description ? `# ${i.description}\n` : '') + (i.command || '');
  if (b.toolName === 'ExitPlanMode') return i.plan || '';
  if (i.file_path) {
    const body = i.content || i.new_string || '';
    return i.file_path + (body ? '\n\n' + String(body).slice(0, 1500) : '');
  }
  return JSON.stringify(i, null, 2);
}

function renderPermission(b) {
  const card = h('div', { class: 'perm-card' + (b.decision ? ' resolved' : '') });
  const title = b.toolName === 'ExitPlanMode' ? 'プランを承認して実行しますか？' : (b.title || `Claude が「${b.toolName}」を使おうとしています`);
  card.append(h('div', { class: 'ptitle' }, h('span', { html: icon('shield') }), h('span', { text: title })));
  if (b.description) card.append(h('div', { class: 'muted small', text: b.description }));
  if (b.toolName === 'ExitPlanMode') { const md = h('div', { class: 'md', html: renderMarkdown(permPreview(b)) }); card.append(h('div', { style: { margin: '8px 0' } }, md)); }
  else card.append(h('pre', { text: permPreview(b) }));
  if (b.decision) {
    card.append(h('div', { class: 'presult', text: { allow: '✓ 許可しました', always: '✓ 常に許可しました', deny: '✕ 拒否しました' }[b.decision] || b.decision }));
  } else {
    const btns = h('div', { class: 'pbtns' },
      h('button', { class: 'btn primary sm', text: '許可', onclick: () => answerPerm(b, 'allow') }),
      b.canAlways ? h('button', { class: 'btn sm', text: '常に許可', title: 'このセッションでは同種の操作を確認しない', onclick: () => answerPerm(b, 'always') }) : null,
      h('button', { class: 'btn danger sm', text: '拒否', onclick: () => answerPerm(b, 'deny') }));
    card.append(btns);
  }
  b.el = card;
  return card;
}

function answerPerm(b, decision) {
  api.claude.permission(b.id, decision);
  rerenderPerm(b, decision);
}

function rerenderPerm(b, decision) {
  b.decision = decision;
  const old = b.el;
  const n = renderPermission(b);
  if (old) old.replaceWith(n);
}

function renderMeta(item) {
  const parts = [];
  if (item.cost) parts.push(`$${item.cost.toFixed(4)}`);
  if (item.usage) parts.push(`入力 ${fmtTokens(item.usage.input)} / 出力 ${fmtTokens(item.usage.output)} トークン`);
  if (item.durationMs) parts.push(`${(item.durationMs / 1000).toFixed(1)}秒`);
  if (item.numTurns > 1) parts.push(`${item.numTurns} ターン`);
  return h('div', { class: 'meta' }, ...parts.map(p => h('span', { text: p })));
}

function renderError(item) {
  const box = h('div', { class: 'err-box' }, h('div', { text: item.text }));
  if (item.auth) {
    box.append(h('div', { class: 'small', style: { marginTop: '6px' }, html: 'Claude Code にログインしていません。下のボタンでターミナルを開き、表示される案内に従って <b>/login</b> を実行してください（または環境変数 <code>ANTHROPIC_API_KEY</code> を設定）。ログイン後、もう一度送信してください。' }));
    box.append(h('div', { class: 'btns' }, h('button', { class: 'btn primary sm', html: icon('login') + 'ターミナルでログイン', onclick: () => api.app.openLogin() })));
  }
  return box;
}

// ---- アシスタント応答（ストリーミング） ----
function startAssistant() {
  const item = { role: 'assistant', blocks: [], ts: Date.now() };
  state.conv.items.push(item);
  const el = renderAssistantItem(item);
  const content = $('.content', el);
  const typing = h('div', { class: 'typing' }, h('i'), h('i'), h('i'), h('span', { text: '考え中…', style: { marginLeft: '6px' } }));
  content.append(typing);
  $('#messages').append(el);
  $('#empty').classList.add('hidden');
  state.cur = { item, el, content, open: null, typing, raf: 0 };
  state.lastAssistant = item;
  scrollToBottom(true);
}

function curContent() {
  if (!state.cur) startAssistant();
  return state.cur;
}

function placeTyping(cur, show) {
  if (!cur.typing) return;
  if (show) cur.content.append(cur.typing);
  else cur.typing.remove();
}

function openTextBlock(cur) {
  if (cur.open) return cur.open;
  const b = { type: 'text', text: '' };
  cur.item.blocks.push(b);
  const el = h('div', { class: 'md streaming' });
  b.el = el;
  cur.content.insertBefore(el, cur.typing && cur.typing.parentNode ? cur.typing : null);
  cur.open = b;
  return b;
}

function scheduleRender(cur) {
  if (cur.raf) return;
  cur.raf = requestAnimationFrame(() => {
    cur.raf = 0;
    if (cur.open) { cur.open.el.innerHTML = renderMarkdown(cur.open.text); }
    scrollToBottom();
  });
}

function closeTextBlock(cur) {
  if (!cur.open) return;
  const b = cur.open;
  cur.open = null;
  if (cur.raf) { cancelAnimationFrame(cur.raf); cur.raf = 0; }
  b.el.classList.remove('streaming');
  b.el.innerHTML = renderMarkdown(b.text);
  enhanceMarkdown(b.el);
  if (!b.text.trim()) { b.el.remove(); cur.item.blocks = cur.item.blocks.filter(x => x !== b); }
}

function appendBlockEl(cur, el) {
  cur.content.insertBefore(el, cur.typing && cur.typing.parentNode ? cur.typing : null);
}

function finishAssistant() {
  const cur = state.cur;
  if (!cur) return;
  closeTextBlock(cur);
  placeTyping(cur, false);
  if (!cur.item.blocks.length) {
    cur.el.remove();
    state.conv.items = state.conv.items.filter(i => i !== cur.item);
  }
  state.cur = null;
}

function onClaudeEvent(ev) {
  switch (ev.type) {
    case 'busy': setBusy(true); break;
    case 'init':
      state.conv.sessionId = ev.sessionId;
      setStatus('応答中…');
      break;
    case 'models': {
      const list = (ev.models || []).map(m => ({ value: m.value, displayName: m.displayName || m.value }));
      if (list.length && JSON.stringify(list) !== JSON.stringify(state.settings.knownModels)) updateSettings({ knownModels: list });
      break;
    }
    case 'status':
      if (ev.status === 'compacting') setStatus('会話を圧縮中…');
      else if (ev.status === 'requesting') setStatus('応答待ち…');
      break;
    case 'thinking': setStatus('考え中…'); break;
    case 'text-delta': {
      const cur = curContent();
      const b = openTextBlock(cur);
      b.text += ev.text;
      setStatus('回答を生成中…');
      scheduleRender(cur);
      break;
    }
    case 'text': {
      if (ev.error === 'authentication_failed') break;
      const cur = curContent();
      const b = openTextBlock(cur);
      b.text = ev.text;
      closeTextBlock(cur);
      scrollToBottom();
      break;
    }
    case 'tool-use': {
      const cur = curContent();
      closeTextBlock(cur);
      const b = { type: 'tool', id: ev.id, name: ev.name, input: ev.input, parent: ev.parent, result: null };
      cur.item.blocks.push(b);
      appendBlockEl(cur, renderTool(b));
      setStatus(`ツール実行中: ${ev.name}`);
      scrollToBottom();
      break;
    }
    case 'tool-result': {
      const cur = state.cur;
      const items = cur ? [cur.item] : [];
      for (const it of items) {
        const b = it.blocks.find(x => x.type === 'tool' && x.id === ev.id);
        if (!b) continue;
        b.result = ev.text; b.isError = ev.isError;
        const old = b.el;
        const n = renderTool(b);
        if (old) { n.open = old.open; old.replaceWith(n); }
      }
      break;
    }
    case 'permission': {
      const cur = curContent();
      closeTextBlock(cur);
      const b = { type: 'perm', id: ev.id, toolName: ev.toolName, input: ev.input, title: ev.title, description: ev.description, canAlways: ev.canAlways, decision: null };
      cur.item.blocks.push(b);
      appendBlockEl(cur, renderPermission(b));
      setStatus('許可を待っています');
      scrollToBottom(true);
      notify('許可が必要です', `${ev.toolName} の実行許可を求めています`);
      break;
    }
    case 'permission-resolved': {
      const cur = state.cur;
      if (!cur) break;
      const b = cur.item.blocks.find(x => x.type === 'perm' && x.id === ev.id);
      if (b && !b.decision) rerenderPerm(b, ev.decision);
      break;
    }
    case 'auth-error':
      state.authError = true;
      break;
    case 'result': {
      finishAssistant();
      state.conv.sessionId = ev.sessionId || state.conv.sessionId;
      const authError = !!state.authError;
      let errorText = null;
      if (state.authError) {
        errorText = 'Claude Code の認証に失敗しました（未ログイン）。POST /api/login またはアプリの「ターミナルでログイン」でログインしてください。';
        addItem({ role: 'error', text: 'Claude Code の認証に失敗しました。', auth: true });
        state.authError = false;
      } else if (ev.isError) {
        errorText = state.interrupted ? '⏹ 中断しました' : (ev.errors && ev.errors.length ? ev.errors.join('\n') : `エラーで終了しました（${ev.subtype}）`);
        addItem({ role: 'error', text: errorText });
      }
      settleWaiters({
        isError: !!(ev.isError || authError), authError, interrupted: !!(ev.isError && state.interrupted), error: errorText, subtype: ev.subtype,
        cost: ev.cost, usage: ev.usage, durationMs: ev.durationMs, numTurns: ev.numTurns, sessionId: state.conv.sessionId,
      });
      if (!ev.isError || ev.cost) {
        state.totalCost += ev.cost || 0;
        addItem({ role: 'meta', cost: ev.cost, usage: ev.usage, durationMs: ev.durationMs, numTurns: ev.numTurns });
        $('#costText').textContent = ev.cost ? `$${ev.cost.toFixed(4)}（計 $${state.totalCost.toFixed(4)}）` : '';
      }
      setBusy(false);
      saveConversation();
      if (!ev.isError) notify('Claude の回答が完了しました', (ev.result || '').replace(/\s+/g, ' ').slice(0, 90));
      break;
    }
    case 'error':
      finishAssistant();
      addItem({ role: 'error', text: ev.message });
      setBusy(false);
      settleWaiters({ isError: true, error: ev.message });
      break;
    case 'idle':
    case 'closed':
      if (state.busy) { finishAssistant(); setBusy(false); settleWaiters({ isError: true, error: 'セッションが終了しました' }); }
      break;
    default: break;
  }
}

function setBusy(b) {
  if (state.busy !== b) api.bridge.emit('busy', { busy: b });
  state.busy = b;
  $('#sendBtn').classList.toggle('hidden', b);
  $('#stopBtn').classList.toggle('hidden', !b);
  setStatus(b ? '応答中…' : null);
}

function setStatus(text) {
  const el = $('#statusText');
  el.classList.toggle('busy', state.busy);
  let t = text;
  if (!t) {
    if (state.recording) t = '録画中…';
    else if (state.live.active) t = 'ライブ監視中';
    else t = state.busy ? '応答中…' : '準備完了';
  }
  $('.txt', el).textContent = t;
}

async function interrupt() {
  if (!state.busy) return;
  state.interrupted = true;
  setStatus('停止しています…');
  await api.claude.interrupt();
}

function scrollToBottom(force = false) {
  const c = $('#chat');
  const near = c.scrollHeight - c.scrollTop - c.clientHeight < 160;
  if (force || near) c.scrollTop = c.scrollHeight;
}

function notify(title, body) {
  if (!state.settings.notifications || document.hasFocus()) return;
  try { new Notification(title, { body: body || '', silent: false }); } catch { /* ignore */ }
  api.win.flash();
}

// ====================================================================== 履歴
let saveTimer = 0;
function saveConversation() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const conv = state.conv;
    if (!conv.items.some(i => i.role === 'user')) return;
    conv.updatedAt = Date.now();
    api.history.save(serializeConv(conv, true));
  }, 300);
}

/** 会話項目から DOM 参照を除いて保存・API 用にする */
function serializeItem(i, forSave = false) {
  if (i.role !== 'assistant') return { ...i };
  return {
    ...i,
    blocks: i.blocks.map(({ el, ...rest }) => (forSave && rest.type === 'perm' && !rest.decision ? { ...rest, decision: 'deny' } : rest)),
  };
}

function serializeConv(conv, forSave = false) {
  return { ...conv, items: conv.items.map(i => serializeItem(i, forSave)) };
}

async function toggleHistory(force) {
  const panel = $('#historyPanel');
  const show = force === undefined ? panel.classList.contains('hidden') : force;
  panel.classList.toggle('hidden', !show);
  $('#backdrop').classList.toggle('hidden', !show);
  if (show) {
    state.historyCache = await api.history.list();
    $('#historySearch').value = '';
    renderHistoryList();
    $('#historySearch').focus();
  }
}

function renderHistoryList() {
  const q = $('#historySearch').value.trim().toLowerCase();
  const list = $('#historyList');
  list.innerHTML = '';
  const items = state.historyCache.filter(c => !q || (c.title || '').toLowerCase().includes(q) || (c.search || '').toLowerCase().includes(q) || (c.cwd || '').toLowerCase().includes(q));
  if (!items.length) { list.append(h('div', { class: 'h-empty', text: q ? '一致する会話がありません' : 'まだ履歴がありません' })); return; }
  for (const c of items) {
    list.append(h('div', { class: 'h-item' + (state.conv && c.id === state.conv.id ? ' current' : ''), onclick: () => loadConversation(c.id) },
      h('div', { class: 'h-body' }, h('div', { class: 'h-title', text: c.title || '(無題)' }), h('div', { class: 'h-sub', text: `${fmtTime(c.updatedAt)} · ${shortPath(c.cwd || '', 34)}` })),
      h('button', {
        class: 'icon-btn', html: icon('trash'), title: '削除',
        onclick: async (e) => { e.stopPropagation(); await api.history.remove(c.id); state.historyCache = state.historyCache.filter(x => x.id !== c.id); renderHistoryList(); },
      })));
  }
}

async function loadConversation(id) {
  if (state.busy) { toast('応答中は切り替えられません', 'error'); throw apiError(409, '応答中は会話を切り替えられません'); }
  const conv = await api.history.load(id);
  if (!conv) { toast('履歴を読み込めません', 'error'); throw apiError(404, '履歴が見つかりません'); }
  toggleHistory(false);
  if (state.live.active) stopLive();
  if (conv.cwd && conv.cwd !== state.settings.cwd) {
    const exists = await api.fs.exists(conv.cwd);
    if (exists === 'dir') await updateSettings({ cwd: conv.cwd, recentCwds: [conv.cwd, ...(state.settings.recentCwds || []).filter(x => x !== conv.cwd)].slice(0, 8) });
    else toast('元の作業フォルダが見つからないため、現在のフォルダで再開します', 'error', 4000);
  }
  state.conv = conv;
  state.cur = null;
  state.totalCost = conv.items.filter(i => i.role === 'meta').reduce((s, i) => s + (i.cost || 0), 0);
  $('#messages').innerHTML = '';
  $('#empty').classList.toggle('hidden', conv.items.length > 0);
  for (const it of conv.items) $('#messages').append(renderItem(it));
  $('#costText').textContent = state.totalCost ? `計 $${state.totalCost.toFixed(4)}` : '';
  await api.claude.resume(conv.sessionId || null);
  scrollToBottom(true);
  toast(conv.sessionId ? '会話を再開しました（続けて質問できます）' : '会話を読み込みました');
  api.bridge.emit('conversation', { id: conv.id, title: conv.title, loaded: true });
  return { id: conv.id, title: conv.title, sessionId: conv.sessionId || null, items: conv.items.length };
}

// ====================================================================== ライトボックス
async function openLightbox(a) {
  const body = h('div', { class: 'modal-body' }, h('img', { class: 'lightbox-img', src: a.url }));
  const foot = h('div', { class: 'modal-foot' },
    h('span', { class: 'ed-info', text: a.w ? `${a.w} × ${a.h}px` : '' }),
    h('button', { class: 'btn', html: icon('copy') + 'コピー', onclick: async () => { const d = await api.fs.readImageFile(a.path); if (d) { await api.clipboard.writeImage(d); toast('コピーしました', 'ok'); } } }),
    h('button', { class: 'btn', html: icon('folder') + 'フォルダで表示', onclick: () => api.files.showItem(a.path) }),
    h('button', {
      class: 'btn primary', html: icon('pencil') + '編集して添付', onclick: async () => {
        const d = await api.fs.readImageFile(a.path);
        if (!d) return;
        Modal.close();
        openImageEditor(d, { onSave: (url) => addImageAttachment(url, { source: 'edited', label: '編集画像' }) });
      },
    }));
  Modal.open(h('div', { style: { display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 40px)' } }, Modal.head(a.label || '画像'), body, foot));
  $('#modalCard').style.width = 'min(1100px, 100%)';
}

// ====================================================================== ライブ監視
/** ライブ監視を開始。overrides: { interval, prompt }（API から一時的に上書き） */
async function startLive(region, overrides = {}) {
  const L = state.live;
  if (L.active) stopLive(true);
  const sec = Math.max(2, Number(overrides.interval) || Number(state.settings.liveInterval) || 5);
  Object.assign(L, { active: true, region, prevSig: null, inflight: false, sent: 0, checks: 0, interval: sec, prompt: overrides.prompt || null, startedAt: Date.now() });
  $('#liveBox').classList.remove('hidden');
  await api.win.setProtected(true);
  await api.capture.liveBorder(region);
  $('#liveInfo').textContent = `${sec}秒ごと`;
  setStatus('ライブ監視中');
  liveTick();
  L.timer = setInterval(liveTick, sec * 1000);
  toast(`ライブ監視を開始しました（${sec}秒ごとに変化があれば送信）`, 'ok');
  api.bridge.emit('live', liveState());
  return liveState();
}

function liveState() {
  const L = state.live;
  return { active: L.active, region: L.region, interval: L.interval || null, prompt: L.active ? (L.prompt || state.settings.livePrompt) : null, sent: L.sent || 0, checks: L.checks || 0, startedAt: L.startedAt || null };
}

async function liveTick() {
  const L = state.live;
  if (!L.active || L.inflight || state.busy) return;
  L.inflight = true;
  try {
    const raw = await api.capture.grabRegion(L.region);
    L.checks = (L.checks || 0) + 1;
    const sig = await imageSignature(raw);
    const d = signatureDiff(sig, L.prevSig);
    const th = Math.max(0.005, Number(state.settings.diffThreshold) || 0.02);
    const sec = L.interval;
    if (L.prevSig && d < th) { $('#liveInfo').textContent = `${sec}秒ごと · 変化なし · 送信 ${L.sent}回`; return; }
    L.prevSig = sig;
    const s = state.settings;
    const norm = await normalizeImage(raw, { maxSize: s.frameMaxSize || 1280, format: 'jpeg', quality: 0.82 });
    const saved = await api.files.saveImage(norm.dataUrl, 'live');
    const ok = await sendMessage(L.prompt || s.livePrompt, [{ id: uid('l'), kind: 'image', dataUrl: norm.dataUrl, path: saved.path, url: saved.url, w: norm.w, h: norm.h, label: 'ライブ' }], { auto: true });
    if (ok) L.sent++;
    $('#liveInfo').textContent = `${sec}秒ごと · 送信 ${L.sent}回`;
    api.bridge.emit('live', liveState());
  } catch (e) {
    toast('ライブ監視エラー: ' + e.message, 'error');
  } finally { L.inflight = false; }
}

function stopLive(silent = false) {
  const L = state.live;
  if (!L.active) return liveState();
  L.active = false;
  clearInterval(L.timer);
  L.timer = null;
  $('#liveBox').classList.add('hidden');
  api.win.setProtected(false);
  api.capture.liveBorder(null);
  setStatus(null);
  if (!silent) toast('ライブ監視を停止しました');
  api.bridge.emit('live', liveState());
  return liveState();
}

// ====================================================================== エクスポート
async function exportConversation() {
  const conv = state.conv;
  if (!conv.items.length) { toast('エクスポートする会話がありません'); return; }
  const name = (conv.title || 'conversation').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) + '.md';
  const p = await api.exporter.save(buildMarkdown(conv), name);
  if (p) toast('エクスポートしました: ' + p, 'ok', 4000);
}

function buildMarkdown(conv) {
  const lines = [`# ${conv.title}`, '', `- 日時: ${new Date(conv.createdAt).toLocaleString()}`, `- 作業フォルダ: ${conv.cwd}`, conv.sessionId ? `- セッションID: ${conv.sessionId}` : '', '', '---', ''];
  for (const it of conv.items) {
    if (it.role === 'user') {
      lines.push('## 👤 ユーザー', '', it.text, '');
      for (const a of it.attachments || []) {
        if (a.kind === 'image') lines.push(`![${a.label || '画像'}](${a.url})`, '');
        else if (a.kind === 'video') { lines.push(`🎬 録画 ${a.duration}秒${a.videoUrl ? ` - [動画ファイル](${a.videoUrl})` : ''}`, ''); for (const f of a.frames || []) lines.push(`![${f.t}s](${f.url})`); lines.push(''); }
        else lines.push(`📎 ${a.path}`, '');
      }
    } else if (it.role === 'assistant') {
      lines.push('## 🤖 Claude', '');
      for (const b of it.blocks) {
        if (b.type === 'text') lines.push(b.text, '');
        else if (b.type === 'tool') lines.push(`> 🔧 **${b.name}** \`${toolBrief(b.name, b.input).replace(/`/g, "'")}\``, '');
      }
    } else if (it.role === 'meta') {
      lines.push(`<sub>$${(it.cost || 0).toFixed(4)} · ${((it.durationMs || 0) / 1000).toFixed(1)}秒</sub>`, '');
    } else if (it.role === 'error') lines.push(`> ⚠ ${it.text}`, '');
  }
  return lines.filter(l => l !== null).join('\n');
}

// ====================================================================== 設定
function openSettings() {
  const s = () => state.settings;
  const set = (patch) => updateSettings(patch);
  const sw = (key, label, desc) => h('div', { class: 'field' }, h('div', { class: 'fl' }, h('span', { text: label }), desc ? h('small', { text: desc }) : null),
    h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: !!s()[key], onchange: (e) => set({ [key]: e.target.checked }) }), h('span')));
  const sel = (key, label, options, desc, conv = (v) => v) => {
    const el = h('select', { onchange: (e) => set({ [key]: conv(e.target.value) }) }, ...options.map(([v, t]) => h('option', { value: v, text: t })));
    el.value = String(s()[key] ?? '');
    return h('div', { class: 'field' }, h('div', { class: 'fl' }, h('span', { text: label }), desc ? h('small', { text: desc }) : null), el);
  };
  const num = (key, label, { min, max, step = 1, desc, scale = 1 } = {}) => h('div', { class: 'field' },
    h('div', { class: 'fl' }, h('span', { text: label }), desc ? h('small', { text: desc }) : null),
    h('input', { type: 'number', min, max, step, value: Math.round((s()[key] ?? 0) * scale * 1000) / 1000, onchange: (e) => { let v = Number(e.target.value); if (Number.isNaN(v)) return; if (min != null) v = Math.max(min, v); if (max != null) v = Math.min(max, v); set({ [key]: v / scale }); } }));
  const area = (key, label, desc) => h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: label }), desc ? h('small', { text: desc }) : null),
    h('textarea', { onchange: (e) => set({ [key]: e.target.value }) }, s()[key] || ''));
  const folder = (key, label, desc, onPick) => {
    const path = h('div', { class: 'path', text: s()[key] });
    return h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: label }), desc ? h('small', { text: desc }) : null), path,
      h('div', { class: 'row' },
        h('button', { class: 'btn sm', html: icon('folder') + '変更…', onclick: async () => { const p = await api.dialog.pickFolder(s()[key]); if (p) { if (onPick) await onPick(p); else await set({ [key]: p }); path.textContent = s()[key]; } } }),
        h('button', { class: 'btn sm', html: icon('external') + '開く', onclick: () => api.files.openPath(s()[key]) })));
  };

  const modelOpts = [['', '既定'], ...((s().knownModels && s().knownModels.length ? s().knownModels : [{ value: 'opus', displayName: 'Opus' }, { value: 'sonnet', displayName: 'Sonnet' }, { value: 'haiku', displayName: 'Haiku' }]).filter(m => m.value && m.value !== 'default').map(m => [m.value, m.displayName || m.value]))];
  const tplText = (s().templates || []).map(t => `${t.name} | ${t.prompt}`).join('\n');
  const scKeys = [['region', '範囲キャプチャ（画像）'], ['video', '範囲録画（映像）'], ['full', '全画面キャプチャ'], ['repeat', '前回の範囲で再キャプチャ'], ['stopRecord', '録画を停止'], ['toggle', 'ウィンドウの表示/非表示']];

  const panes = {
    '一般': () => [
      sel('theme', 'テーマ', [['system', 'システムに合わせる'], ['light', 'ライト'], ['dark', 'ダーク']]),
      num('fontSize', '文字サイズ', { min: 11, max: 22, desc: 'Ctrl + / Ctrl - でも変更できます' }),
      sw('alwaysOnTop', '常に最前面に表示'),
      sw('compact', 'コンパクト表示', '画面の隅に小さく表示します'),
      sw('minimizeToTray', '閉じるとタスクトレイに常駐', 'グローバルショートカットをいつでも使えます'),
      sw('notifications', '回答完了・許可要求を通知', 'ウィンドウが非アクティブのときデスクトップ通知します'),
    ],
    'Claude': () => [
      folder('cwd', '作業フォルダ', 'Claude Code がファイルを読み書きするフォルダです', (p) => changeCwd(p)),
      sel('model', 'モデル', modelOpts),
      sel('effort', '推論レベル (effort)', [['', '既定'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']], '高いほど深く考えます（時間・コスト増）'),
      sel('permissionMode', '権限モード', [['default', '確認してから実行'], ['acceptEdits', 'ファイル編集を自動許可'], ['plan', 'プランモード（実行しない）'], ['bypassPermissions', 'すべて自動許可（注意）']]),
      area('appendSystemPrompt', '追加の指示（システムプロンプト）', '毎回の会話に追加される指示。例:「回答は簡潔に」'),
      h('div', { class: 'field' }, h('div', { class: 'fl' }, h('span', { text: 'Claude Code にログイン' }), h('small', { text: 'ターミナルで Claude Code を起動し /login を実行します' })),
        h('button', { class: 'btn sm', html: icon('login') + 'ログイン', onclick: () => api.app.openLogin() })),
    ],
    'キャプチャ': () => [
      sw('hideOnCapture', 'キャプチャ時にこのアプリを隠す'),
      sel('captureDelay', '遅延キャプチャ', [['0', 'なし'], ['3', '3秒'], ['5', '5秒'], ['10', '10秒']], null, Number),
      sw('openEditorAfterCapture', 'キャプチャ後に編集画面を開く'),
      folder('captureDir', '保存先フォルダ', 'キャプチャ画像・録画を自動保存します'),
      num('imageMaxSize', '画像の最大サイズ（長辺 px）', { min: 320, max: 7680, step: 10, desc: '大きい画像は自動で縮小して送信します' }),
      sel('imageFormat', '画像形式', [['png', 'PNG（高画質）'], ['jpeg', 'JPEG（軽量）']]),
      num('jpegQuality', 'JPEG 品質（%）', { min: 30, max: 100, scale: 100 }),
    ],
    '映像': () => [
      num('frameInterval', 'フレーム抽出間隔（秒）', { min: 0.2, max: 30, step: 0.1 }),
      num('maxFrames', '送信する最大フレーム数', { min: 1, max: 20, desc: '多い場合は均等に間引きます' }),
      num('frameMaxSize', 'フレームの最大サイズ（長辺 px）', { min: 320, max: 3840, step: 10 }),
      num('diffThreshold', '変化検出のしきい値（%）', { min: 0, max: 50, step: 0.5, scale: 100, desc: 'この割合以上変化したフレームだけを残します（ライブ監視にも適用）' }),
      num('maxRecordSec', '最大録画時間（秒）', { min: 3, max: 1800 }),
    ],
    'ライブ監視': () => [
      num('liveInterval', 'キャプチャ間隔（秒）', { min: 2, max: 3600, desc: '画面に変化があったときだけ送信します' }),
      area('livePrompt', '送信するプロンプト'),
    ],
    'テンプレート': () => [
      h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: 'プロンプトテンプレート' }), h('small', { text: '1行に1つ「名前 | プロンプト」の形式で入力します' })),
        h('textarea', {
          style: { minHeight: '220px' }, onchange: (e) => {
            const list = e.target.value.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const i = l.indexOf('|'); return i < 0 ? { name: l.slice(0, 12), prompt: l } : { name: l.slice(0, i).trim(), prompt: l.slice(i + 1).trim() }; }).filter(t => t.prompt);
            set({ templates: list });
          },
        }, tplText)),
    ],
    'ショートカット': () => [
      h('p', { class: 'muted small', text: 'どのアプリを使っていても有効なグローバルショートカットです。例: CommandOrControl+Shift+1（空欄で無効）' }),
      ...scKeys.map(([k, label]) => h('div', { class: 'field' }, h('span', { text: label }),
        h('input', { type: 'text', value: (s().shortcuts || {})[k] || '', style: { width: '230px' }, onchange: (e) => set({ shortcuts: { ...s().shortcuts, [k]: e.target.value.trim() } }) }))),
    ],
    'API': () => {
      const status = h('div', { class: 'path', text: '確認中…' });
      const tokenEl = h('input', { type: 'password', readonly: true, style: { width: '100%', fontFamily: 'var(--mono)' } });
      const example = h('pre', { class: 'api-example' });
      const refresh = async () => {
        const info = await api.apiServer.info();
        status.textContent = info.running ? `稼働中: ${info.url}` : (info.enabled ? `停止中（${info.error || '起動待ち'}）` : '無効');
        status.style.color = info.running ? 'var(--ok)' : 'var(--danger)';
        tokenEl.value = info.token || '';
        example.textContent = `# PowerShell（<トークン> は上の「コピー」で貼り付け）\n$h = @{ Authorization = "Bearer <トークン>" }\nInvoke-RestMethod ${info.url}/state -Headers $h\nInvoke-RestMethod ${info.url}/capture/full -Method Post -Headers $h\nInvoke-RestMethod ${info.url}/chat -Method Post -Headers $h -ContentType "application/json; charset=utf-8" -Body '{"text":"この画面を説明して"}'\n\n# 付属の CLI（接続情報は ${info.file} から自動で読みます）\nnpm run cli -- capture full\nnpm run cli -- chat "この画面を説明して"`;
      };
      setTimeout(refresh, 0);
      return [
        h('p', { class: 'muted small', text: 'このパソコン内のスクリプトやツールから、キャプチャ・録画・ライブ監視・チャット・履歴・設定などすべての機能を HTTP で操作できます。127.0.0.1 でのみ待ち受け、トークンで認証します。' }),
        sw('apiEnabled', 'ローカル API を有効にする'),
        num('apiPort', 'ポート番号', { min: 1024, max: 65535 }),
        h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: '状態' })), status),
        h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: 'アクセストークン' }), h('small', { text: 'Authorization: Bearer <トークン> で送ります。他人に教えないでください。' })), tokenEl,
          h('div', { class: 'row' },
            h('button', { class: 'btn sm', text: '表示', onclick: (e) => { tokenEl.type = tokenEl.type === 'password' ? 'text' : 'password'; e.currentTarget.textContent = tokenEl.type === 'password' ? '表示' : '隠す'; } }),
            h('button', { class: 'btn sm', html: icon('copy') + 'コピー', onclick: () => { api.clipboard.writeText(tokenEl.value); toast('トークンをコピーしました', 'ok'); } }),
            h('button', { class: 'btn sm danger', html: icon('repeat') + '再発行', onclick: async () => { await api.apiServer.regenerate(); await refresh(); toast('トークンを再発行しました（古いトークンは無効になります）', 'ok'); } }))),
        h('div', { class: 'field col' }, h('div', { class: 'fl' }, h('span', { text: '使い方の例' }), h('small', { text: 'エンドポイント一覧は GET /api、詳しくは API.md を参照' })), example),
      ];
    },
  };

  const nav = h('nav');
  const pane = h('div', { class: 'pane' });
  const show = (name) => {
    $$('button', nav).forEach(b => b.classList.toggle('active', b.textContent === name));
    pane.innerHTML = '';
    pane.append(...panes[name]());
    hydrateIcons(pane);
  };
  for (const name of Object.keys(panes)) nav.append(h('button', { text: name, onclick: () => show(name) }));
  const foot = h('div', { class: 'modal-foot' },
    h('button', { class: 'btn danger', text: '初期設定に戻す', onclick: async () => { state.settings = await api.settings.reset(); applySettings(); show('一般'); toast('設定を初期化しました'); } }),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn primary', text: '閉じる', onclick: () => Modal.close() }));
  Modal.open(h('div', { style: { display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 40px)' } }, Modal.head('設定'), h('div', { class: 'settings' }, nav, pane), foot));
  $('#modalCard').style.width = 'min(780px, 100%)';
  show('一般');
}

function openShortcuts() {
  const sc = state.settings.shortcuts || {};
  const rows = [
    ['グローバル（どこでも）', null],
    [accelLabel(sc.region), '範囲キャプチャ（画像）'], [accelLabel(sc.video), '範囲録画（映像）'], [accelLabel(sc.full), '全画面キャプチャ'],
    [accelLabel(sc.repeat), '前回の範囲で再キャプチャ'], [accelLabel(sc.stopRecord), '録画を停止'], [accelLabel(sc.toggle), 'ウィンドウの表示/非表示'],
    ['アプリ内', null],
    ['Enter / Shift+Enter', '送信 / 改行'], ['Esc', '応答の停止・ダイアログを閉じる'], ['↑ / ↓', '入力履歴'],
    ['Ctrl+1 / 2 / 3 / 4', '範囲 / 全画面 / ウィンドウ / 前回（現在のモードで）'], ['Alt+I / V / L', '画像 / 映像 / ライブ モード'],
    ['Ctrl+V', 'クリップボードの画像を貼り付け'], ['Ctrl+N', '新しい会話'], ['Ctrl+H', '履歴'], ['Ctrl+E', 'エクスポート'], ['Ctrl+,', '設定'],
    ['Ctrl + / - / 0', '文字サイズ'], ['F1', 'このヘルプ'],
    ['範囲選択中', null], ['ドラッグ', '範囲を選択'], ['Enter', 'ディスプレイ全体'], ['Esc / 右クリック', 'キャンセル'],
    ['編集画面', null], ['P / R / A / T / M / C', 'ペン / 矩形 / 矢印 / テキスト / モザイク / トリミング'], ['Ctrl+Z / Ctrl+Y', '元に戻す / やり直し'],
  ];
  const table = h('table', { class: 'kbd-table' });
  for (const [k, v] of rows) {
    if (v === null) table.append(h('tr', {}, h('td', { colspan: 2 }, h('b', { text: k }))));
    else table.append(h('tr', {}, h('td', {}, ...String(k).split(' / ').flatMap((x, i) => [i ? ' / ' : null, h('kbd', { text: x })])), h('td', { text: v })));
  }
  Modal.open(h('div', { style: { display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 40px)' } }, Modal.head('キーボードショートカット'), h('div', { class: 'modal-body' }, table)));
}

init().catch(e => { console.error(e); document.body.prepend(h('div', { class: 'err-box', text: '初期化エラー: ' + e.message })); });
