'use strict';
// Claude Agent SDK（Claude Code をライブラリとして使う）とのセッション管理
const path = require('path');
const fs = require('fs');

let sdkPromise = null;
function loadSdk() {
  if (!sdkPromise) sdkPromise = import('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
}

/** push で値を流し込める AsyncIterable（ストリーミング入力用） */
class InputQueue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(v) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false }); else this.items.push(v);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(r => this.waiters.push(r));
      },
      return: () => { this.close(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }
}

/** Claude Code セッション内から起動された場合に、親セッション用の環境変数を引き継がないようにする */
function cleanEnv() {
  const env = { ...process.env };
  const nested = env.CLAUDECODE || env.CLAUDE_CODE_CHILD_SESSION || env.CLAUDE_CODE_SESSION_ID;
  if (nested) {
    for (const k of Object.keys(env)) {
      if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k.startsWith('CLAUDE_AGENT_SDK') || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT' || k.startsWith('CLAUDE_PREVIEW')) delete env[k];
    }
    delete env.ANTHROPIC_BASE_URL;
  }
  return env;
}

function findClaudeExecutable(appRoot) {
  const candidates = [
    path.join(appRoot, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude'),
  ].map(p => p.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')); // インストール版: asar 内の exe は実行できないため展開先を使う
  return candidates.find(p => fs.existsSync(p)) || 'claude';
}

class ClaudeManager {
  /**
   * @param {object} deps
   * @param {(ev: object) => void} deps.emit レンダラへイベント送信
   * @param {() => object} deps.getSettings
   */
  constructor({ emit, getSettings }) {
    this.emit = emit;
    this.getSettings = getSettings;
    this.q = null;
    this.input = null;
    this.sessionId = null;
    this.resumeId = null;
    this.busy = false;
    this.startedWith = null; // 再起動が必要なオプションのスナップショット
    this.pendingPerms = new Map();
    this.permSeq = 0;
  }

  optionKey(s) {
    return JSON.stringify({ cwd: s.cwd, bypass: s.permissionMode === 'bypassPermissions', append: s.appendSystemPrompt || '', effort: s.effort || '' });
  }

  async ensureStarted() {
    const s = this.getSettings();
    if (this.q && this.startedWith === this.optionKey(s)) return;
    if (this.q) {
      // 再起動が必要な設定が変わった → 同じ会話を引き継いで再起動
      this.resumeId = this.sessionId || this.resumeId;
      this.stop();
    }
    const { query } = await loadSdk();
    this.input = new InputQueue();
    const options = {
      cwd: s.cwd,
      includePartialMessages: true,
      permissionMode: s.permissionMode || 'default',
      canUseTool: (toolName, input, opts) => this.askPermission(toolName, input, opts),
      disallowedTools: ['AskUserQuestion'],
      env: cleanEnv(),
      stderr: (d) => { if (process.env.CC_DEBUG) process.stderr.write('[claude] ' + d); },
      systemPrompt: {
        type: 'preset', preset: 'claude_code',
        append: [
          'あなたは「Capture Claude」アプリ経由で利用されています。ユーザーは画面キャプチャ画像や画面録画から抽出したフレームを添付して質問します。画像の内容を丁寧に読み取り、日本語で回答してください。',
          s.appendSystemPrompt || '',
        ].filter(Boolean).join('\n\n'),
      },
    };
    if (s.model) options.model = s.model;
    if (s.effort) options.effort = s.effort;
    if (s.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true;
    if (this.resumeId) options.resume = this.resumeId;
    try {
      const pathToExe = findClaudeExecutable(path.join(__dirname, '..', '..'));
      if (pathToExe !== 'claude') options.pathToClaudeCodeExecutable = pathToExe;
    } catch { /* SDK の自動解決に任せる */ }

    const q = query({ prompt: this.input, options });
    this.q = q;
    this.startedWith = this.optionKey(s);
    this.loop(q);
  }

  async loop(q) {
    try {
      for await (const m of q) {
        if (this.q !== q) break;
        this.handle(m, q);
      }
    } catch (e) {
      if (this.q === q) this.emit({ type: 'error', message: String(e && e.message || e) });
    } finally {
      if (this.q === q) {
        this.q = null; this.input = null; this.startedWith = null;
        if (this.busy) { this.busy = false; this.emit({ type: 'idle' }); }
        this.emit({ type: 'closed' });
      }
    }
  }

  handle(m, q) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.sessionId = m.session_id;
          this.emit({ type: 'init', sessionId: m.session_id, model: m.model, cwd: m.cwd, permissionMode: m.permissionMode, apiKeySource: m.apiKeySource, version: m.claude_code_version });
          q.supportedModels().then(list => this.emit({ type: 'models', models: list })).catch(() => {});
        } else if (m.subtype === 'status') {
          this.emit({ type: 'status', status: m.status || null });
        } else if (m.subtype === 'compact_boundary') {
          this.emit({ type: 'status', status: 'compacted' });
        }
        break;
      case 'stream_event': {
        if (m.parent_tool_use_id) break;
        const ev = m.event;
        if (ev && ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
          this.emit({ type: 'text-delta', text: ev.delta.text });
        } else if (ev && ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'thinking') {
          this.emit({ type: 'thinking' });
        }
        break;
      }
      case 'assistant': {
        if (m.error === 'authentication_failed') { this.emit({ type: 'auth-error' }); }
        const content = (m.message && m.message.content) || [];
        for (const b of content) {
          if (b.type === 'text') {
            if (m.parent_tool_use_id) continue;
            this.emit({ type: 'text', text: b.text, error: m.error || null });
          } else if (b.type === 'tool_use') {
            this.emit({ type: 'tool-use', id: b.id, name: b.name, input: b.input, parent: m.parent_tool_use_id || null });
          }
        }
        break;
      }
      case 'user': {
        const content = m.message && Array.isArray(m.message.content) ? m.message.content : [];
        for (const b of content) {
          if (b.type === 'tool_result') {
            let text = '';
            if (typeof b.content === 'string') text = b.content;
            else if (Array.isArray(b.content)) text = b.content.map(c => c.type === 'text' ? c.text : `[${c.type}]`).join('\n');
            this.emit({ type: 'tool-result', id: b.tool_use_id, text: text.slice(0, 20000), isError: !!b.is_error });
          }
        }
        break;
      }
      case 'result':
        this.busy = false;
        this.sessionId = m.session_id || this.sessionId;
        this.emit({
          type: 'result', subtype: m.subtype, isError: !!m.is_error, sessionId: this.sessionId,
          cost: m.total_cost_usd || 0, durationMs: m.duration_ms || 0, numTurns: m.num_turns || 0,
          usage: m.usage ? { input: (m.usage.input_tokens || 0) + (m.usage.cache_read_input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0), output: m.usage.output_tokens || 0 } : null,
          errors: m.errors || null, result: m.subtype === 'success' ? m.result : null,
        });
        break;
      default:
        break;
    }
  }

  askPermission(toolName, input, opts) {
    const id = 'perm-' + (++this.permSeq);
    return new Promise((resolve) => {
      const done = (decision) => {
        if (!this.pendingPerms.has(id)) return;
        this.pendingPerms.delete(id);
        if (decision === 'allow') resolve({ behavior: 'allow', updatedInput: input });
        else if (decision === 'always') resolve({ behavior: 'allow', updatedInput: input, updatedPermissions: opts && opts.suggestions ? opts.suggestions : undefined });
        else resolve({ behavior: 'deny', message: 'ユーザーがこの操作を拒否しました。' });
        this.emit({ type: 'permission-resolved', id, decision });
      };
      const info = {
        id, toolName, input,
        title: opts && opts.title, description: opts && opts.description, reason: opts && opts.decisionReason,
        canAlways: !!(opts && opts.suggestions && opts.suggestions.length), requestedAt: Date.now(),
      };
      this.pendingPerms.set(id, { done, info });
      if (opts && opts.signal) opts.signal.addEventListener('abort', () => done('deny'), { once: true });
      this.emit({ type: 'permission', ...info });
    });
  }

  /** 応答待ちの許可リクエスト一覧 */
  listPermissions() { return [...this.pendingPerms.values()].map(p => p.info); }

  respondPermission(id, decision) {
    const p = this.pendingPerms.get(id);
    if (!p) return false;
    p.done(decision);
    return true;
  }

  denyAllPermissions() { for (const p of [...this.pendingPerms.values()]) p.done('deny'); }

  async send(content) {
    await this.ensureStarted();
    this.busy = true;
    this.emit({ type: 'busy' });
    this.input.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });
  }

  async interrupt() {
    this.denyAllPermissions();
    if (this.q) { try { await this.q.interrupt(); } catch (e) { this.emit({ type: 'error', message: '中断に失敗: ' + e.message }); } }
  }

  async applyLive() {
    // モデル / 権限モードは実行中のセッションにそのまま反映
    const s = this.getSettings();
    if (!this.q) return;
    try { await this.q.setModel(s.model || undefined); } catch { /* ignore */ }
    if (s.permissionMode !== 'bypassPermissions') {
      try { await this.q.setPermissionMode(s.permissionMode || 'default'); } catch { /* ignore */ }
    }
  }

  stop() {
    this.denyAllPermissions();
    const q = this.q;
    this.q = null;
    if (this.input) this.input.close();
    this.input = null;
    this.startedWith = null;
    if (q) { try { q.close(); } catch { /* ignore */ } }
    if (this.busy) { this.busy = false; this.emit({ type: 'idle' }); }
  }

  /** 新しい会話 */
  reset() { this.stop(); this.sessionId = null; this.resumeId = null; }

  /** 保存済み会話を再開（次の送信時に resume） */
  resume(sessionId) { this.stop(); this.sessionId = sessionId || null; this.resumeId = sessionId || null; }
}

module.exports = { ClaudeManager, cleanEnv, findClaudeExecutable };
