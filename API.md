# Capture Claude ローカル API

Capture Claude の **すべての機能**（キャプチャ・録画・ライブ監視・注釈・チャット・許可・履歴・設定・ウィンドウ操作）を、同じパソコン内のスクリプトやツールから HTTP で操作できます。
API で行った操作はアプリの画面にもそのまま反映されます（例: API で送ったメッセージはチャット欄に表示されます）。

- 待ち受け: `http://127.0.0.1:47823/api`（ポートは設定で変更可。127.0.0.1 のみで、外部からは接続できません）
- 認証: `Authorization: Bearer <トークン>`（`X-API-Key` ヘッダー、または `?token=` でも可）
- トークン: アプリの **設定 › API** で確認・コピー・再発行できます
- 接続情報ファイル: アプリ起動中は `%APPDATA%\Capture Claude\api.json` に `url` と `token` が書き出されます（付属 CLI はここから読みます）
- ブラウザ上の Web ページからの呼び出し（`Origin` ヘッダー付き）は拒否します
- 応答はすべて JSON（`{"ok": true, ...}`／エラー時は `{"ok": false, "error": "..."}` と HTTP ステータス）。画像・動画・Markdown を返すエンドポイントは本体をそのまま返します
- `GET /api` でエンドポイント一覧（説明付き）を取得できます

## クイックスタート

```powershell
$api = Get-Content "$env:APPDATA\Capture Claude\api.json" | ConvertFrom-Json
$h = @{ Authorization = "Bearer $($api.token)" }

# 全画面をキャプチャして添付
Invoke-RestMethod "$($api.url)/capture/full" -Method Post -Headers $h

# 添付した画像について質問し、回答を待つ
$body = @{ text = "この画面のエラーの原因は？" } | ConvertTo-Json
(Invoke-RestMethod "$($api.url)/chat" -Method Post -Headers $h -ContentType "application/json; charset=utf-8" -Body $body).text
```

```bash
TOKEN=...   # 設定 › API でコピー
curl -s -X POST http://127.0.0.1:47823/api/capture/rect -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"x":0,"y":0,"width":800,"height":600}'
curl -s -X POST http://127.0.0.1:47823/api/chat -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"template":"エラー解析"}'
```

付属の CLI（下記）を使うともっと簡単です:

```powershell
npm run cli -- capture full
npm run cli -- chat "この画面のエラーの原因は？"
```

## エンドポイント一覧

### 基本

| メソッド | パス | 説明 |
|---|---|---|
| GET | `/api/health` | 稼働確認（認証不要） |
| GET | `/api` | API 情報とエンドポイント一覧 |
| GET | `/api/state` | 状態（モード、応答中か、添付、ライブ監視、録画、許可待ち、設定の要点、入力欄） |
| GET | `/api/events` | Server-Sent Events（[イベント](#イベントsse)参照） |

### キャプチャ

画像のキャプチャは既定で **添付** され、`attachment` を返します。`"attach": false` を付けると添付せずに `image`（`mediaType`, `base64`, `width`, `height`）を返します。
共通オプション: `mode`（`image` 既定 / `video` / `live`）、`delay`（秒）。座標は DIP（Windows の表示スケール適用前の座標）です。

| メソッド | パス | ボディ | 説明 |
|---|---|---|---|
| GET | `/api/displays` | | ディスプレイ一覧（`id`, `bounds`, `scaleFactor`, `primary`） |
| GET | `/api/windows` | `?thumbs=1` | ウィンドウ一覧（`id`, `name`） |
| POST | `/api/capture/region` | `mode`, `delay`, `attach` | 画面上で範囲を選択（ユーザー操作）。キャンセル時 `{"cancelled": true}` |
| POST | `/api/capture/full` | `displayId?`, `mode`, … | 全画面（省略時はカーソルのあるディスプレイ） |
| POST | `/api/capture/repeat` | `mode`, … | 前回の範囲 |
| POST | `/api/capture/rect` | `displayId?`, `x`, `y`, `width`, `height`, `mode`, … | 座標指定（対話なし） |
| POST | `/api/capture/window` | `id`, `mode`, … | ウィンドウ |
| POST | `/api/capture/cancel` | | 範囲選択中のオーバーレイを閉じる |
| POST | `/api/capture/clipboard` | | クリップボードの画像を添付 |

`mode: "video"` は録画開始（下記）、`mode: "live"` は範囲を返すだけです（ライブ監視は `/api/live/start`）。

### 録画（映像モード）

| メソッド | パス | ボディ | 説明 |
|---|---|---|---|
| GET | `/api/record` | | 状態（`recording`, `paused`, `elapsed`, `frames`, `target`） |
| POST | `/api/record/start` | `target`: `select` / `full` / `last` / `rect`（`x,y,width,height`）/ `window`（`windowId`）、`delay` | 録画開始 |
| POST | `/api/record/stop` | `wait`（既定 true）, `timeoutMs` | 停止して保存・添付。`attachment` を返す |
| POST | `/api/record/pause` / `resume` | | 一時停止 / 再開 |
| POST | `/api/record/cancel` | | 破棄 |
| POST | `/api/record/clip` | `seconds` と録画対象（既定 `full`） | 指定秒数だけ録画して添付まで行う |

録画の添付は `frames`（`index`, `t` 秒, `on`, `path`）を持ちます。送信されるのは `on: true` のフレームです。

### ライブ監視

| メソッド | パス | ボディ | 説明 |
|---|---|---|---|
| GET | `/api/live` | | 状態（`active`, `interval`, `prompt`, `checks`, `sent`） |
| POST | `/api/live/start` | `target`: `select` / `full` / `last` / `rect`、`interval`（秒）、`prompt` | 開始（`interval`・`prompt` は省略時に設定値） |
| POST | `/api/live/stop` | | 停止 |

### 添付・注釈

| メソッド | パス | ボディ | 説明 |
|---|---|---|---|
| GET | `/api/attachments` | | 送信待ちの添付一覧 |
| POST | `/api/attachments` | `path` / `paths` / `image`（base64 か data URL）+ `mediaType`, `label` | 追加（画像以外のファイルはパスを Claude に渡す） |
| DELETE | `/api/attachments` | | すべて削除 |
| GET | `/api/attachments/:id` | | 詳細 |
| DELETE | `/api/attachments/:id` | | 削除 |
| GET | `/api/attachments/:id/file` | `?frame=N` | ファイル本体（画像 / 録画の WebM / N フレーム目の JPEG） |
| POST | `/api/attachments/:id/annotate` | `ops` | 画像に注釈を描き込む（下記） |
| POST | `/api/attachments/:id/frames` | `on`: `[1,3]` / `"all"` / `"none"` | 録画の送信フレームを選ぶ（1 始まり） |
| POST | `/api/attachments/:id/copy` | | クリップボードへコピー |
| POST | `/api/attachments/:id/edit` | | 編集画面を開く（画面操作） |
| POST | `/api/annotate` | `image`, `ops` | 任意の画像に注釈を描いて返す（添付しない） |

**注釈 `ops`**（画像のピクセル座標。上から順に適用）

| type | パラメーター |
|---|---|
| `rect` | `x`, `y`, `w`, `h`, `color?`, `width?`（線の太さ） |
| `arrow` | `x`, `y`, `w`, `h`（始点から終点へ）または `x1`, `y1`, `x2`, `y2` |
| `pen` | `points`: `[[x,y], ...]` |
| `text` | `x`, `y`, `text`, `size?` |
| `mosaic` | `x`, `y`, `w`, `h`（モザイクで隠す） |
| `crop` | `x`, `y`, `w`, `h`（以降の座標は切り抜き後の画像基準） |

```json
{ "ops": [
  { "type": "mosaic", "x": 40, "y": 80, "w": 300, "h": 30 },
  { "type": "rect", "x": 20, "y": 200, "w": 400, "h": 120, "color": "#e5484d" },
  { "type": "text", "x": 20, "y": 330, "text": "ここでエラー", "size": 28 }
] }
```

### チャット（Claude Code）

**`POST /api/chat`**

| フィールド | 既定 | 説明 |
|---|---|---|
| `text` | | メッセージ |
| `template` | | テンプレート名（`text` があれば後ろに続けます） |
| `attachments` | `"pending"` | 送る添付: `"pending"`（送信待ちすべて）/ `"none"` / `[id, ...]` |
| `images` | | 追加の画像（base64・data URL、または `{ "data", "mediaType" }`） |
| `files` | | Claude に読ませるファイルのパス |
| `wait` | `true` | 回答完了まで待つ。`false` なら受付だけ返す |
| `timeoutMs` | 600000 | 待つ最大時間 |

`wait: true` の応答:

```json
{
  "ok": true, "conversationId": "c...", "text": "回答本文",
  "blocks": [ { "type": "text", "text": "..." }, { "type": "tool", "name": "Bash", "input": {}, "result": "..." } ],
  "isError": false, "cost": 0.0123, "usage": { "input": 1234, "output": 456 }, "durationMs": 8200, "sessionId": "..."
}
```

未ログイン時は `isError: true`, `authError: true` が返ります（`POST /api/login` でログイン画面を開けます）。応答中に送ると `409` です。

| メソッド | パス | 説明 |
|---|---|---|
| POST | `/api/chat/stop` | 応答を停止 |
| POST | `/api/chat/new` | 新しい会話 |
| GET | `/api/chat` | 現在の会話（全メッセージ） |
| GET | `/api/chat/last` | 直近の回答 |
| GET | `/api/chat/export` | Markdown で取得 |
| POST | `/api/chat/export` | `path` に Markdown を保存 |
| POST | `/api/input` | 入力欄に `text` を入れる（下書き） |
| GET | `/api/permissions` | ツール実行の許可待ち一覧 |
| POST | `/api/permissions/:id` | `decision`: `allow` / `always` / `deny` |
| GET | `/api/templates` | テンプレート一覧 |
| PUT | `/api/templates` | `templates`: `[{ "name", "prompt" }]` で置き換え |

### 履歴

| メソッド | パス | 説明 |
|---|---|---|
| GET | `/api/history` | 一覧（`?q=` で検索） |
| GET | `/api/history/:id` | 全内容 |
| GET | `/api/history/:id/export` | Markdown |
| POST | `/api/history/:id/open` | 開いて再開（続けて `/api/chat` で質問できます） |
| DELETE | `/api/history/:id` | 削除 |

### 設定・アプリ

| メソッド | パス | ボディ | 説明 |
|---|---|---|---|
| GET | `/api/settings` | | すべての設定（トークンを除く） |
| PATCH | `/api/settings` | 変更したいキーと値 | 例: `{"model":"sonnet","permissionMode":"acceptEdits","liveInterval":10}` |
| POST | `/api/settings/reset` | | 初期化 |
| POST | `/api/mode` | `mode` | 画像 / 映像 / ライブ モード |
| POST | `/api/cwd` | `path` | 作業フォルダ変更（会話はリセット） |
| POST | `/api/window` | `action`: `show` / `hide` / `toggle` / `focus` / `minimize`、`compact`, `alwaysOnTop`, `bounds` | ウィンドウ操作 |
| POST | `/api/ui/open` | `panel`: `settings` / `history` / `shortcuts` / `windows` | 画面を開く |
| POST | `/api/ui/toast` | `message`, `type` | 画面に通知 |
| POST | `/api/login` | | ターミナルで Claude Code のログインを開く |
| POST | `/api/files/open` | `target`: `captures` / `cwd` / `userData` / フォルダのパス | フォルダを開く |
| POST | `/api/app/quit` | | アプリを終了 |

## イベント（SSE）

`GET /api/events`（`?token=` で認証可）で、次のイベントがリアルタイムに届きます。

| event | 内容 |
|---|---|
| `hello` | 接続直後 |
| `claude` | Claude Code のイベント（`text-delta` ストリーミング、`tool-use`、`tool-result`、`permission`、`result` など） |
| `reply` | 回答完了（`text`, `blocks`, `cost`, `isError` など） |
| `message` | 会話にメッセージが追加された |
| `busy` | 応答中かどうかの変化 |
| `attachments` | 送信待ち添付の変化 |
| `recording` | 録画の開始・終了・状態 |
| `live` | ライブ監視の状態 |
| `mode` / `settings` / `conversation` | モード・設定の変更、会話の開始・読み込み |
| `status` | エラー通知 |

```powershell
npm run cli -- events
```

## CLI

`npm run cli -- <コマンド>`（または `node bin/capture-claude.js <コマンド>`）。`help` で全コマンドを表示します。

```powershell
npm run cli -- capture rect 0 0 800 600 --no-attach --out shot.png   # 添付せず PNG 保存
npm run cli -- record clip 5 full                                     # 5秒録画して添付
npm run cli -- chat "この録画の操作手順をまとめて"
npm run cli -- live start full --interval 10 --prompt "エラーが出たら教えて"
npm run cli -- annotate <id> '[{"type":"mosaic","x":0,"y":0,"w":300,"h":40}]'
npm run cli -- permissions
npm run cli -- allow perm-3
npm run cli -- settings permissionMode="acceptEdits"
npm run cli -- raw GET /api/state
```

接続先は `api.json` から自動で読みます。別の場所を使う場合は環境変数 `CAPTURE_CLAUDE_URL` / `CAPTURE_CLAUDE_TOKEN` を設定します。

## セキュリティ

- この API は Claude Code を操作でき、権限モードによってはコマンド実行やファイル編集につながります。**トークンは他人に渡さないでください**。漏れた場合は 設定 › API › 再発行 で無効化できます
- 127.0.0.1 以外からは接続できません。`Host` がループバック以外のリクエストと、ブラウザの `Origin` 付きリクエストは拒否します
- 不要なら 設定 › API で無効にできます（無効時は `api.json` も削除されます）
