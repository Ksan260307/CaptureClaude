'use strict';
// メインプロセス → 画面（レンダラー）への RPC。
// 会話・添付・ライブ監視などの状態は画面側にあるため、API や添付処理はこれ経由で画面の関数を呼ぶ。
const { ipcMain } = require('electron');

class BridgeError extends Error {
  constructor(message, status = 500) { super(message); this.status = status; }
}

class RendererBridge {
  constructor(getWindow) {
    this.getWindow = getWindow;
    this.seq = 0;
    this.pending = new Map();
    this.ready = false;
    this.readyWaiters = [];
    this.eventListeners = [];

    ipcMain.on('bridge:ready', (e) => {
      const win = this.getWindow();
      if (!win || e.sender !== win.webContents) return;
      this.ready = true;
      for (const w of this.readyWaiters.splice(0)) w();
    });
    ipcMain.on('bridge:reply', (_e, msg) => {
      const p = this.pending.get(msg && msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new BridgeError(msg.error || '画面側でエラーが発生しました', msg.status || 500));
    });
    ipcMain.on('bridge:event', (_e, ev) => {
      for (const fn of this.eventListeners) { try { fn(ev.type, ev.data); } catch { /* ignore */ } }
    });
  }

  /** 画面の再読み込み・ウィンドウ破棄時に呼ぶ */
  reset() {
    this.ready = false;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new BridgeError('画面が再読み込みされました', 503)); this.pending.delete(id); }
  }

  onEvent(fn) { this.eventListeners.push(fn); }

  waitReady(ms = 15000) {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new BridgeError('画面の準備ができていません', 503)), ms);
      this.readyWaiters.push(() => { clearTimeout(t); resolve(); });
    });
  }

  async call(method, params = {}, timeoutMs = 30000) {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) throw new BridgeError('メインウィンドウがありません', 503);
    await this.waitReady();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`画面からの応答がタイムアウトしました (${method})`, 504));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      win.webContents.send('bridge:call', { id, method, params });
    });
  }
}

module.exports = { RendererBridge, BridgeError };
