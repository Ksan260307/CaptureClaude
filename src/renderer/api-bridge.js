'use strict';
/* メインプロセス（ローカル API・キャプチャ処理）から呼ばれる画面側の機能。
   会話・添付・ライブ監視の状態は画面にあるため、ここで受けて app.js の関数を呼ぶ。 */

const chatWaiters = [];

/** 応答完了を待つ（送信直前に登録する） */
function waitForReply(item, timeoutMs) {
  return new Promise((resolve) => {
    const w = { item, resolve, timer: 0 };
    w.timer = setTimeout(() => {
      const i = chatWaiters.indexOf(w);
      if (i >= 0) chatWaiters.splice(i, 1);
      resolve({ ...assistantSummary(item), timeout: true, busy: state.busy });
    }, timeoutMs);
    chatWaiters.push(w);
  });
}

/** 応答完了・エラー時に app.js から呼ばれる */
function settleWaiters(meta) {
  for (const w of chatWaiters.splice(0)) {
    clearTimeout(w.timer);
    w.resolve({ ...assistantSummary(w.item), ...meta });
  }
  // SSE 購読者へ: 直前に完了した回答
  api.bridge.emit('reply', { conversationId: state.conv && state.conv.id, ...assistantSummary(state.lastAssistant), ...meta });
}

function assistantSummary(item) {
  if (!item) return { text: '', blocks: [] };
  const blocks = (item.blocks || []).map(({ el, ...b }) => b);
  return { text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n'), blocks };
}

function findAttachment(id) {
  const a = state.attachments.find(x => x.id === id);
  if (!a) throw apiError(404, '添付が見つかりません: ' + id);
  return a;
}

const BRIDGE = {
  // ---- 状態
  'state.get': () => ({
    mode: state.mode, busy: state.busy, recording: state.recording,
    live: liveState(),
    attachments: state.attachments.map(summarizeAttachment),
    conversation: state.conv ? { id: state.conv.id, title: state.conv.title, sessionId: state.conv.sessionId, cwd: state.conv.cwd, messages: state.conv.items.length, totalCost: state.totalCost } : null,
    input: $('#input').value,
  }),
  'mode.set': ({ mode }) => { setMode(mode); return { mode: state.mode }; },
  'cwd.set': async ({ path }) => {
    if (!(await changeCwd(path))) throw apiError(409, '応答中は作業フォルダを変更できません');
    return { cwd: state.settings.cwd, conversationId: state.conv.id };
  },

  // ---- 添付
  'attachments.list': () => state.attachments.map(summarizeAttachment),
  'attachments.get': ({ id }) => summarizeAttachment(state.attachments.find(x => x.id === id)),
  /** image（data URL）/ path / meta（キャプチャ結果） */
  'attachments.add': async (p) => {
    if (p.path) return summarizeAttachment(await addFilePath(p.path, { quiet: true }));
    let label = p.label || '画像';
    let source = p.source || 'capture';
    if (p.meta) {
      const m = p.meta;
      const labels = { region: '範囲キャプチャ', fullscreen: '全画面', window: m.name || 'ウィンドウ', repeat: '前回範囲' };
      label = labels[m.source] || 'キャプチャ';
      source = m.source || 'capture';
    }
    const att = await addImageAttachment(p.image, { source, label, fromCapture: !!p.fromCapture, quiet: true });
    return summarizeAttachment(att);
  },
  'attachments.addVideo': (v) => summarizeAttachment(addVideoAttachment(v)),
  'attachments.remove': ({ id }) => { findAttachment(id); removeAttachment(id); return { removed: id }; },
  'attachments.clear': () => { const n = state.attachments.length; state.attachments = []; renderAttachments(); return { removed: n }; },
  'attachments.annotate': async ({ id, ops }) => {
    const att = findAttachment(id);
    if (att.kind !== 'image') throw apiError(400, '画像の添付にのみ注釈を描けます');
    const url = await applyAnnotations(att.dataUrl, ops);
    const s = state.settings;
    const norm = await normalizeImage(url, { maxSize: s.imageMaxSize, format: s.imageFormat, quality: s.jpegQuality });
    const saved = await api.files.saveImage(norm.dataUrl, 'edited');
    Object.assign(att, { dataUrl: norm.dataUrl, path: saved.path, url: saved.url, w: norm.w, h: norm.h });
    renderAttachments();
    return summarizeAttachment(att);
  },
  'attachments.frames': ({ id, on }) => {
    const att = findAttachment(id);
    if (att.kind !== 'video') throw apiError(400, '録画の添付ではありません');
    if (on === 'all' || on === 'none') att.frames.forEach(f => { f.on = on === 'all'; });
    else if (Array.isArray(on)) att.frames.forEach((f, i) => { f.on = on.includes(i + 1); });
    else throw apiError(400, 'on は [1,2,...]（1 始まり）か "all" / "none" です');
    renderAttachments();
    return summarizeAttachment(att);
  },
  'attachments.edit': ({ id }) => {
    const att = findAttachment(id);
    if (att.kind === 'image') editAttachment(att);
    else if (att.kind === 'video') previewVideo(att);
    else throw apiError(400, 'ファイル添付は編集できません');
    api.win.focus();
    return { opened: true };
  },
  'annotate.apply': ({ image, ops }) => applyAnnotations(image, ops),

  // ---- チャット
  'chat.send': async (p) => {
    if (state.busy) throw apiError(409, '応答中です。POST /api/chat/stop で停止するか完了を待ってください');
    let text = p.text != null ? String(p.text) : '';
    if (p.template) {
      const t = (state.settings.templates || []).find(x => x.name === p.template);
      if (!t) throw apiError(404, 'テンプレートが見つかりません: ' + p.template);
      text = text ? `${t.prompt}\n\n${text}` : t.prompt;
    }
    // 送る添付: "pending"（既定: 送信待ちの添付すべて）/ "none" / [id, ...]
    const sel = p.attachments === undefined ? 'pending' : p.attachments;
    let atts;
    if (sel === 'pending') atts = state.attachments.slice();
    else if (sel === 'none') atts = [];
    else if (Array.isArray(sel)) atts = sel.map(findAttachment);
    else throw apiError(400, 'attachments は "pending" / "none" / [id] です');
    const extra = [];
    for (const img of p.images || []) {
      const dataUrl = typeof img === 'string' ? (img.startsWith('data:') ? img : `data:image/png;base64,${img}`) : `data:${img.mediaType || 'image/png'};base64,${img.data}`;
      extra.push(await makeImageAttachment(dataUrl, { source: 'api', label: 'API画像' }));
    }
    for (const f of p.files || []) extra.push({ id: uid('f'), kind: 'file', path: f, name: String(f).split(/[\\/]/).pop() });
    const all = [...atts, ...extra];
    if (!text.trim() && !all.length) throw apiError(400, 'text・template・添付のいずれかが必要です');

    let waiter = null;
    const wantWait = p.wait !== false;
    const item = await sendMessage(text, all, {
      onStart: (assistant) => { if (wantWait) waiter = waitForReply(assistant, p.timeoutMs || 600000); },
    });
    if (!item) throw apiError(400, '送信できませんでした（画像は1回に20枚まで）');
    // 送った添付を送信待ちから外す
    state.attachments = state.attachments.filter(a => !atts.includes(a));
    renderAttachments();
    if (!wantWait) return { accepted: true, conversationId: state.conv.id };
    const res = await waiter;
    return { conversationId: state.conv.id, ...res };
  },
  'chat.new': () => {
    if (!newConversation(true)) throw apiError(409, '応答中は新しい会話を始められません');
    return { conversationId: state.conv.id };
  },
  'chat.get': () => serializeConv(state.conv),
  'chat.last': () => {
    const item = state.conv.items.slice().reverse().find(i => i.role === 'assistant');
    if (!item) throw apiError(404, 'まだ回答がありません');
    return { conversationId: state.conv.id, ...assistantSummary(item), busy: state.busy && state.cur && state.cur.item === item };
  },
  'export.markdown': async ({ id }) => {
    const conv = id ? await api.history.load(id) : state.conv;
    if (!conv) throw apiError(404, '履歴が見つかりません');
    return buildMarkdown(conv);
  },
  'history.open': ({ id }) => loadConversation(id),
  'input.set': ({ text }) => { const t = $('#input'); t.value = text; autosize(); t.focus(); return { text }; },

  // ---- ライブ監視
  'live.start': ({ region, interval, prompt }) => {
    if (state.recording) throw apiError(409, '録画中はライブ監視を開始できません');
    return startLive(region, { interval, prompt });
  },
  'live.stop': () => stopLive(),
  'live.state': () => liveState(),

  // ---- 画面
  'ui.open': ({ panel }) => {
    const panels = {
      settings: openSettings, history: () => toggleHistory(true), shortcuts: openShortcuts,
      windows: () => openWindowPicker(state.mode === 'live' ? 'image' : state.mode),
    };
    if (!panels[panel]) throw apiError(400, 'panel は ' + Object.keys(panels).join(' / ') + ' のいずれかです');
    if (Modal.isOpen()) Modal.close();
    panels[panel]();
    api.win.focus();
    return { opened: panel };
  },
  'ui.toast': ({ message, type }) => { toast(message, ['info', 'ok', 'error'].includes(type) ? type : 'info', 4000); return {}; },
};

/** contextBridge を越えるとエラーの status が失われるため、エラーは { __error } で返す */
async function handleBridgeCall(method, params) {
  try {
    const fn = BRIDGE[method];
    if (!fn) throw apiError(404, '不明な操作: ' + method);
    const result = await fn(params || {});
    return result === undefined ? null : result;
  } catch (e) {
    return { __error: { message: String((e && e.message) || e), status: (e && e.status) || 500 } };
  }
}
