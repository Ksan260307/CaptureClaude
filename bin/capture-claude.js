#!/usr/bin/env node
'use strict';
// Capture Claude ローカル API のコマンドラインクライアント（Node.js 18 以降）
// 接続情報は起動中のアプリが書き出す api.json から読む。環境変数 CAPTURE_CLAUDE_URL / CAPTURE_CLAUDE_TOKEN でも指定可。
const fs = require('fs');
const os = require('os');
const path = require('path');

const HELP = `Capture Claude CLI

使い方: capture-claude <コマンド> [引数] [オプション]

  基本
    state                         アプリの状態
    endpoints                     API エンドポイント一覧
    events                        リアルタイム通知を表示（Ctrl+C で終了）

  キャプチャ（--mode image|video|live, --delay 秒, --no-attach で添付せず画像を返す, --out file.png で保存）
    capture region                画面上で範囲を選択
    capture full [displayId]      全画面
    capture repeat                前回の範囲
    capture rect X Y W H [displayId]
    capture window <id>           ウィンドウ（windows で id を確認）
    capture clipboard             クリップボードの画像を添付
    displays | windows            ディスプレイ / ウィンドウ一覧

  録画
    record start [select|full|last|window <id>|X Y W H]
    record stop | pause | resume | cancel | status
    record clip <秒> [full|last|X Y W H]   指定秒数録画して添付

  ライブ監視
    live start [select|full|last|X Y W H] [--interval 秒] [--prompt "..."]
    live stop | status

  チャット
    chat "メッセージ" [--template 名前] [--image file]... [--file path]... [--no-wait] [--no-attachments]
    stop | new | messages | last
    export [file.md]              Markdown（file 省略で標準出力）
    permissions                   許可待ち一覧
    allow <id> | always <id> | deny <id>

  添付
    attachments                   一覧
    attach <file>...              ファイル・画像を添付
    detach <id|all>               削除
    annotate <id> '<ops JSON>'    注釈を描く 例: '[{"type":"rect","x":10,"y":10,"w":200,"h":80}]'
    frames <id> <1,3,5|all|none>  録画の送信フレームを選択
    get-file <id> <out> [--frame N]  添付ファイルを保存

  履歴・設定・その他
    history [検索語] | open <id> | delete <id>
    settings [key=value ...]      値は JSON として解釈（例: liveInterval=10 alwaysOnTop=true）
    templates
    mode <image|video|live> | cwd <path>
    window <show|hide|toggle|focus|minimize> [--compact true|false] [--top true|false]
    ui <settings|history|shortcuts|windows> | toast "メッセージ"
    open-folder [captures|cwd|userData|path]
    login | quit
    raw <METHOD> <path> ['JSON']  任意のエンドポイントを呼ぶ
`;

function userDataDir() {
  if (process.env.CC_USER_DATA) return process.env.CC_USER_DATA;
  const name = 'Capture Claude';
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), name);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', name);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), name);
}

function config() {
  let url = process.env.CAPTURE_CLAUDE_URL, token = process.env.CAPTURE_CLAUDE_TOKEN;
  if (!url || !token) {
    const file = path.join(userDataDir(), 'api.json');
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      url = url || j.url; token = token || j.token;
    } catch {
      die(`API の接続情報が見つかりません（${file}）。Capture Claude を起動し、設定 › API で API を有効にしてください。`);
    }
  }
  return { url: url.replace(/\/+$/, ''), token };
}

function die(msg, code = 1) { process.stderr.write(msg + '\n'); process.exit(code); }

async function call(method, p, body, { raw = false } = {}) {
  const { url, token } = config();
  const target = url.replace(/\/api$/, '') + (p.startsWith('/api') ? p : '/api' + (p.startsWith('/') ? p : '/' + p));
  let res;
  try {
    res = await fetch(target, {
      method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    die(`接続できません（${target}）: ${e.cause ? e.cause.code || e.cause.message : e.message}。Capture Claude が起動しているか確認してください。`);
  }
  if (raw && res.ok) return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) die(`エラー ${res.status}: ${data && data.error ? data.error : text}`);
  return data;
}

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--no-')) opt[a.slice(5)] = false;
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      if (opt[k] !== undefined) opt[k] = [].concat(opt[k], v); else opt[k] = v;
    } else pos.push(a);
  }
  return { pos, opt };
}

const print = (d) => process.stdout.write((typeof d === 'string' ? d : JSON.stringify(d, null, 2)) + '\n');
const num = (v) => (v === undefined ? undefined : Number(v));
const list = (v) => (v === undefined ? [] : [].concat(v));

function target(pos) {
  // [select|full|last|window <id>|X Y W H]
  if (!pos.length) return {};
  if (pos[0] === 'window') return { target: 'window', windowId: pos[1] };
  if (['select', 'full', 'last'].includes(pos[0])) return { target: pos[0], displayId: pos[1] };
  if (pos.length >= 4 && pos.slice(0, 4).every(x => !isNaN(Number(x)))) return { target: 'rect', x: num(pos[0]), y: num(pos[1]), width: num(pos[2]), height: num(pos[3]), displayId: pos[4] };
  die('対象は select / full / last / window <id> / X Y W H のいずれかです');
}

function saveImageOrPrint(res, out) {
  if (res && res.image && out) {
    fs.writeFileSync(out, Buffer.from(res.image.base64, 'base64'));
    print({ saved: path.resolve(out), width: res.image.width, height: res.image.height });
  } else if (res && res.image) {
    print({ ...res, image: { ...res.image, base64: `(${res.image.base64.length} 文字。--out で保存できます)` } });
  } else print(res);
}

function mime(file) {
  return { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(file).toLowerCase()];
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = pos;
  const capBody = () => ({ mode: opt.mode, delay: num(opt.delay), ...(opt.attach === false ? { attach: false } : {}) });

  switch (cmd) {
    case undefined: case 'help': case '-h': print(HELP); break;
    case 'state': print(await call('GET', '/state')); break;
    case 'endpoints': {
      const r = await call('GET', '/api');
      for (const e of r.endpoints) print(`${e.method.padEnd(6)} ${e.path.padEnd(34)} ${e.description}`);
      break;
    }
    case 'events': {
      const { url, token } = config();
      const res = await fetch(url + '/events', { headers: { Authorization: `Bearer ${token}` } }).catch(e => die('接続できません: ' + e.message));
      if (!res.ok) die(`エラー ${res.status}`);
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = (block.match(/^event: (.*)$/m) || [])[1];
          const data = (block.match(/^data: (.*)$/m) || [])[1];
          if (ev) print(`[${new Date().toLocaleTimeString()}] ${ev} ${data || ''}`);
        }
      }
      break;
    }
    case 'displays': print(await call('GET', '/displays')); break;
    case 'windows': {
      const r = await call('GET', '/windows');
      for (const w of r.windows) print(`${w.id}\t${w.name}`);
      break;
    }
    case 'capture': {
      let r;
      if (sub === 'region') r = await call('POST', '/capture/region', capBody());
      else if (sub === 'full') r = await call('POST', '/capture/full', { ...capBody(), displayId: rest[0] });
      else if (sub === 'repeat') r = await call('POST', '/capture/repeat', capBody());
      else if (sub === 'rect') {
        if (rest.length < 4) die('capture rect X Y W H [displayId]');
        r = await call('POST', '/capture/rect', { ...capBody(), x: num(rest[0]), y: num(rest[1]), width: num(rest[2]), height: num(rest[3]), displayId: rest[4] });
      } else if (sub === 'window') r = await call('POST', '/capture/window', { ...capBody(), id: rest[0] });
      else if (sub === 'clipboard') r = await call('POST', '/capture/clipboard', {});
      else die('capture region|full|repeat|rect|window|clipboard');
      saveImageOrPrint(r, opt.out);
      break;
    }
    case 'record': {
      if (sub === 'start') print(await call('POST', '/record/start', { ...target(rest), delay: num(opt.delay) }));
      else if (sub === 'clip') print(await call('POST', '/record/clip', { seconds: num(rest[0]) || 5, ...target(rest.slice(1)) }));
      else if (['stop', 'pause', 'resume', 'cancel'].includes(sub)) print(await call('POST', '/record/' + sub, {}));
      else if (sub === 'status' || !sub) print(await call('GET', '/record'));
      else die('record start|stop|pause|resume|cancel|status|clip');
      break;
    }
    case 'live': {
      if (sub === 'start') print(await call('POST', '/live/start', { ...target(rest), interval: num(opt.interval), prompt: opt.prompt }));
      else if (sub === 'stop') print(await call('POST', '/live/stop', {}));
      else print(await call('GET', '/live'));
      break;
    }
    case 'chat': {
      const text = [sub, ...rest].filter(x => x !== undefined).join(' ');
      const images = list(opt.image).map(f => ({ mediaType: mime(f) || 'image/png', data: fs.readFileSync(f).toString('base64') }));
      const body = {
        text, template: opt.template, images, files: list(opt.file).map(f => path.resolve(f)),
        wait: opt.wait !== false, ...(opt.attachments === false ? { attachments: 'none' } : {}), timeoutMs: num(opt.timeout) ? num(opt.timeout) * 1000 : undefined,
      };
      const r = await call('POST', '/chat', body);
      if (body.wait) {
        if (r.error) process.stderr.write(`⚠ ${r.error}\n`);
        print(r.text || '(テキストの回答なし)');
        if (opt.json) print(r);
        else if (r.cost) process.stderr.write(`— $${r.cost.toFixed(4)} · ${(r.durationMs / 1000).toFixed(1)}秒\n`);
      } else print(r);
      break;
    }
    case 'stop': print(await call('POST', '/chat/stop', {})); break;
    case 'new': print(await call('POST', '/chat/new', {})); break;
    case 'messages': print(await call('GET', '/chat')); break;
    case 'last': { const r = await call('GET', '/chat/last'); print(opt.json ? r : r.text); break; }
    case 'export': {
      if (sub) print(await call('POST', '/chat/export', { path: path.resolve(sub) }));
      else process.stdout.write((await call('GET', '/chat/export', undefined, { raw: true })).toString('utf8'));
      break;
    }
    case 'permissions': print(await call('GET', '/permissions')); break;
    case 'allow': case 'always': case 'deny':
      if (!sub) die(`${cmd} <id>`);
      print(await call('POST', '/permissions/' + encodeURIComponent(sub), { decision: cmd }));
      break;
    case 'attachments': print(await call('GET', '/attachments')); break;
    case 'attach': {
      const files = [sub, ...rest].filter(Boolean).map(f => path.resolve(f));
      if (!files.length) die('attach <file>...');
      print(await call('POST', '/attachments', { paths: files }));
      break;
    }
    case 'detach':
      if (!sub) die('detach <id|all>');
      print(sub === 'all' ? await call('DELETE', '/attachments') : await call('DELETE', '/attachments/' + encodeURIComponent(sub)));
      break;
    case 'annotate': {
      if (!sub || !rest[0]) die("annotate <id> '<ops JSON>'");
      print(await call('POST', `/attachments/${encodeURIComponent(sub)}/annotate`, { ops: JSON.parse(rest[0]) }));
      break;
    }
    case 'frames': {
      if (!sub || !rest[0]) die('frames <id> <1,3,5|all|none>');
      const on = ['all', 'none'].includes(rest[0]) ? rest[0] : rest[0].split(',').map(Number);
      print(await call('POST', `/attachments/${encodeURIComponent(sub)}/frames`, { on }));
      break;
    }
    case 'get-file': {
      if (!sub || !rest[0]) die('get-file <id> <out> [--frame N]');
      const buf = await call('GET', `/attachments/${encodeURIComponent(sub)}/file${opt.frame ? '?frame=' + opt.frame : ''}`, undefined, { raw: true });
      fs.writeFileSync(rest[0], buf);
      print({ saved: path.resolve(rest[0]), bytes: buf.length });
      break;
    }
    case 'history': {
      const r = await call('GET', '/history' + (sub ? '?q=' + encodeURIComponent([sub, ...rest].join(' ')) : ''));
      for (const c of r.history) print(`${c.id}\t${new Date(c.updatedAt).toLocaleString()}\t${c.title}`);
      break;
    }
    case 'open': if (!sub) die('open <id>'); print(await call('POST', `/history/${encodeURIComponent(sub)}/open`, {})); break;
    case 'delete': if (!sub) die('delete <id>'); print(await call('DELETE', `/history/${encodeURIComponent(sub)}`)); break;
    case 'settings': {
      const pairs = [sub, ...rest].filter(Boolean);
      if (!pairs.length) { print(await call('GET', '/settings')); break; }
      const patch = {};
      for (const p of pairs) {
        const i = p.indexOf('=');
        if (i < 0) die('settings key=value の形式で指定してください');
        const v = p.slice(i + 1);
        try { patch[p.slice(0, i)] = JSON.parse(v); } catch { patch[p.slice(0, i)] = v; }
      }
      print(await call('PATCH', '/settings', patch));
      break;
    }
    case 'templates': print(await call('GET', '/templates')); break;
    case 'mode': print(await call('POST', '/mode', { mode: sub })); break;
    case 'cwd': if (!sub) die('cwd <path>'); print(await call('POST', '/cwd', { path: path.resolve(sub) })); break;
    case 'window': {
      const b = { action: sub };
      if (opt.compact !== undefined) b.compact = String(opt.compact) === 'true';
      if (opt.top !== undefined) b.alwaysOnTop = String(opt.top) === 'true';
      print(await call('POST', '/window', b));
      break;
    }
    case 'ui': print(await call('POST', '/ui/open', { panel: sub })); break;
    case 'toast': print(await call('POST', '/ui/toast', { message: [sub, ...rest].join(' '), type: opt.type })); break;
    case 'open-folder': print(await call('POST', '/files/open', { target: sub && !['captures', 'cwd', 'userData'].includes(sub) ? path.resolve(sub) : sub })); break;
    case 'login': print(await call('POST', '/login', {})); break;
    case 'quit': print(await call('POST', '/app/quit', {})); break;
    case 'raw': {
      if (!sub || !rest[0]) die("raw <METHOD> <path> ['JSON']");
      const r = await call(sub.toUpperCase(), rest[0], rest[1] ? JSON.parse(rest[1]) : (['GET', 'DELETE'].includes(sub.toUpperCase()) ? undefined : {}));
      print(r);
      break;
    }
    default: die(`不明なコマンド: ${cmd}\n\n${HELP}`);
  }
}

main().catch(e => die(e.stack || String(e)));
