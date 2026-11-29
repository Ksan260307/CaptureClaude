'use strict';
// 設定と会話履歴を userData 配下の JSON ファイルに保存する
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULT_TEMPLATES = [
  { name: '解説', prompt: 'この画面の内容を説明してください。' },
  { name: 'エラー解析', prompt: '画面に表示されているエラーの原因と解決策を教えてください。' },
  { name: 'UIレビュー', prompt: 'このUIのデザインと使いやすさをレビューし、具体的な改善点を挙げてください。' },
  { name: 'コード化', prompt: 'このUIをHTML/CSSで再現するコードを書いてください。' },
  { name: '文字起こし', prompt: '画像内のテキストをすべて正確に書き起こしてください。' },
  { name: '翻訳', prompt: '画面のテキストを日本語に翻訳してください。' },
  { name: '操作手順', prompt: 'この録画の操作手順をステップごとにまとめてください。' },
  { name: 'バグ分析', prompt: 'この録画から不具合の再現手順と考えられる原因を分析してください。' },
];

function defaults() {
  return {
    theme: 'system', // system | light | dark
    fontSize: 14,
    alwaysOnTop: false,
    compact: false,
    minimizeToTray: false,
    notifications: true,
    cwd: app.getPath('home'),
    recentCwds: [],
    model: '',
    effort: '',
    permissionMode: 'default',
    appendSystemPrompt: '',
    knownModels: [],
    // キャプチャ
    hideOnCapture: true,
    captureDelay: 0,
    captureDir: path.join(app.getPath('pictures'), 'CaptureClaude'),
    imageMaxSize: 1920,
    imageFormat: 'png', // png | jpeg
    jpegQuality: 0.85,
    openEditorAfterCapture: false,
    lastRegion: null,
    // 映像
    frameInterval: 1.0,
    maxFrames: 10,
    frameMaxSize: 1280,
    diffThreshold: 0.02,
    maxRecordSec: 60,
    // ライブ監視
    liveInterval: 5,
    livePrompt: '画面の変化を確認し、エラーや問題、気づいた点があれば簡潔に指摘してください。問題がなければ「異常なし」とだけ答えてください。',
    shortcuts: {
      region: 'CommandOrControl+Shift+1',
      video: 'CommandOrControl+Shift+2',
      full: 'CommandOrControl+Shift+3',
      repeat: 'CommandOrControl+Shift+4',
      stopRecord: 'CommandOrControl+Shift+0',
      toggle: 'CommandOrControl+Shift+Space',
    },
    templates: DEFAULT_TEMPLATES,
    windowBounds: null,
    // ローカル API（127.0.0.1 のみ）
    apiEnabled: true,
    apiPort: 47823,
    apiToken: '',
  };
}

class Store {
  constructor() {
    this.dir = app.getPath('userData');
    this.file = path.join(this.dir, 'settings.json');
    this.historyDir = path.join(this.dir, 'history');
    fs.mkdirSync(this.historyDir, { recursive: true });
    this.data = defaults();
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...this.data, ...saved, shortcuts: { ...this.data.shortcuts, ...(saved.shortcuts || {}) } };
    } catch { /* 初回起動 */ }
  }

  get(key) { return key ? this.data[key] : this.data; }

  set(patch) {
    this.data = { ...this.data, ...patch };
    this.save();
    return this.data;
  }

  save() {
    try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2)); } catch (e) { console.error('settings save failed', e); }
  }

  reset() {
    const keep = { windowBounds: this.data.windowBounds, recentCwds: this.data.recentCwds, apiToken: this.data.apiToken };
    this.data = { ...defaults(), ...keep };
    this.save();
    return this.data;
  }

  // ---- 履歴 ----
  safeId(id) { return String(id).replace(/[^a-zA-Z0-9_-]/g, ''); }

  listHistory() {
    const out = [];
    for (const f of fs.readdirSync(this.historyDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(this.historyDir, f), 'utf8'));
        const text = (c.items || []).filter(i => i.role === 'user' || i.role === 'assistant')
          .map(i => i.text || (i.blocks || []).filter(b => b.type === 'text').map(b => b.text).join(' ')).join(' ');
        out.push({ id: c.id, title: c.title, cwd: c.cwd, updatedAt: c.updatedAt, createdAt: c.createdAt, count: (c.items || []).length, search: text.slice(0, 4000) });
      } catch { /* 壊れたファイルは無視 */ }
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  loadHistory(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.historyDir, this.safeId(id) + '.json'), 'utf8')); } catch { return null; }
  }

  saveHistory(conv) {
    if (!conv || !conv.id) return false;
    fs.writeFileSync(path.join(this.historyDir, this.safeId(conv.id) + '.json'), JSON.stringify(conv));
    return true;
  }

  deleteHistory(id) {
    try { fs.unlinkSync(path.join(this.historyDir, this.safeId(id) + '.json')); return true; } catch { return false; }
  }
}

module.exports = { Store, DEFAULT_TEMPLATES };
