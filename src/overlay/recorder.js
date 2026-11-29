'use strict';
// 録画コントロールバー兼レコーダー: 画面ストリームを範囲で切り抜き、WebM 録画とフレーム抽出を行う
(() => {
  const api = window.overlayApi.recorder;
  const $ = (id) => document.getElementById(id);
  const video = $('v');
  let cfg, stream, recorder, chunks = [], drawTimer, sampleTimer, clockTimer;
  let crop, outCanvas, outCtx, frameCanvas, frameCtx, sigCanvas, sigCtx;
  let paused = false, elapsed = 0, lastTick = 0, frames = [], lastSig = null, totalSampled = 0, finished = false, stopRequested = false;

  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  function fail(e) {
    if (finished) return;
    finished = true;
    cleanup();
    api.error(e && e.message ? e.message : String(e));
  }

  function cleanup() {
    clearInterval(drawTimer); clearInterval(sampleTimer); clearInterval(clockTimer);
    if (stream) stream.getTracks().forEach(t => t.stop());
  }

  function signature() {
    sigCtx.drawImage(outCanvas, 0, 0, sigCanvas.width, sigCanvas.height);
    const d = sigCtx.getImageData(0, 0, sigCanvas.width, sigCanvas.height).data;
    const g = new Uint8Array(d.length / 4);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    return g;
  }
  function diff(a, b) {
    if (!a || !b) return 1;
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / (a.length * 255);
  }

  function sample(force = false) {
    if (!outCanvas || (paused && !force)) return;
    totalSampled++;
    const sig = signature();
    const d = diff(sig, lastSig);
    if (frames.length && !force && d < cfg.settings.diffThreshold) return;
    if (force && frames.length && d < cfg.settings.diffThreshold / 2) return;
    lastSig = sig;
    frameCtx.drawImage(outCanvas, 0, 0, frameCanvas.width, frameCanvas.height);
    frames.push({ dataUrl: frameCanvas.toDataURL('image/jpeg', 0.82), t: Math.round(elapsed * 10) / 10 });
    $('info').textContent = `抽出 ${frames.length} フレーム`;
  }

  function pickFrames(list, max) {
    if (list.length <= max) return list;
    const out = [];
    for (let i = 0; i < max; i++) out.push(list[Math.round(i * (list.length - 1) / (max - 1))]);
    return out.filter((f, i, a) => a.indexOf(f) === i);
  }

  async function start(config) {
    cfg = config;
    const s = cfg.settings;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: false });
    } catch (e) { fail(new Error('画面ストリームを取得できません: ' + e.message)); return; }
    video.srcObject = stream;
    await video.play().catch(() => {});
    if (!video.videoWidth) await new Promise(r => video.addEventListener('loadedmetadata', r, { once: true }));
    const vw = video.videoWidth, vh = video.videoHeight;
    if (cfg.crop) {
      const sx = vw / cfg.crop.displayWidth, sy = vh / cfg.crop.displayHeight;
      crop = { x: Math.round(cfg.crop.rect.x * sx), y: Math.round(cfg.crop.rect.y * sy), w: Math.round(cfg.crop.rect.width * sx), h: Math.round(cfg.crop.rect.height * sy) };
      crop.w = Math.max(2, Math.min(crop.w, vw - crop.x)); crop.h = Math.max(2, Math.min(crop.h, vh - crop.y));
    } else crop = { x: 0, y: 0, w: vw, h: vh };

    const scaleTo = (w, h, max) => { const k = Math.min(1, max / Math.max(w, h)); return [Math.max(2, Math.round(w * k / 2) * 2), Math.max(2, Math.round(h * k / 2) * 2)]; };
    const [ow, oh] = scaleTo(crop.w, crop.h, 1920);
    outCanvas = document.createElement('canvas'); outCanvas.width = ow; outCanvas.height = oh; outCtx = outCanvas.getContext('2d', { willReadFrequently: false });
    const [fw, fh] = scaleTo(crop.w, crop.h, s.frameMaxSize || 1280);
    frameCanvas = document.createElement('canvas'); frameCanvas.width = fw; frameCanvas.height = fh; frameCtx = frameCanvas.getContext('2d');
    sigCanvas = document.createElement('canvas'); sigCanvas.width = 48; sigCanvas.height = Math.max(8, Math.round(48 * oh / ow)); sigCtx = sigCanvas.getContext('2d', { willReadFrequently: true });

    const draw = () => { if (video.readyState >= 2) outCtx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, ow, oh); };
    draw();
    drawTimer = setInterval(draw, 1000 / 30);

    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
    recorder = new MediaRecorder(outCanvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 4_000_000 });
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = finalize;
    recorder.start(1000);

    lastTick = performance.now();
    clockTimer = setInterval(() => {
      const now = performance.now();
      if (!paused) elapsed += (now - lastTick) / 1000;
      lastTick = now;
      $('time').textContent = fmt(elapsed);
      if (s.maxRecordSec && elapsed >= s.maxRecordSec) stop();
    }, 200);
    setTimeout(() => sample(true), 150);
    sampleTimer = setInterval(() => sample(false), Math.max(200, (s.frameInterval || 1) * 1000));
    $('info').textContent = `${crop.w}×${crop.h} 録画中`;
    if (stopRequested) setTimeout(stop, 300); // 準備中に停止が押された場合
  }

  function stop() {
    if (finished) return;
    if (!recorder) { stopRequested = true; $('info').textContent = '準備中… (停止待ち)'; return; }
    sample(true);
    clearInterval(sampleTimer); clearInterval(clockTimer);
    if (recorder.state !== 'inactive') recorder.stop();
  }

  async function finalize() {
    if (finished) return;
    finished = true;
    cleanup();
    $('info').textContent = '保存中…';
    try {
      const blob = new Blob(chunks, { type: 'video/webm' });
      const buf = await blob.arrayBuffer();
      const picked = pickFrames(frames, Math.max(1, cfg.settings.maxFrames || 10));
      api.finished({
        video: new Uint8Array(buf), frames: picked.map(f => ({ dataUrl: f.dataUrl, t: f.t })),
        duration: Math.round(elapsed * 10) / 10, width: crop.w, height: crop.h, totalSampled: frames.length,
      });
    } catch (e) { api.error(e.message); }
  }

  function setPaused(p) {
    if (!recorder || finished || p === paused) return;
    paused = p;
    if (paused) recorder.pause(); else recorder.resume();
    document.getElementById('bar').classList.toggle('paused', paused);
    $('pause').querySelector('span').textContent = paused ? '再開' : '一時停止';
    reportState();
  }

  function cancel() {
    if (finished) return;
    finished = true;
    try { if (recorder && recorder.state !== 'inactive') { recorder.onstop = null; recorder.stop(); } } catch { /* ignore */ }
    cleanup();
    api.finished({ cancelled: true });
  }

  // 状態をメインプロセスへ通知（API の録画ステータス用）
  let lastReport = '';
  function reportState() {
    const st = { paused, elapsed: Math.round(elapsed * 10) / 10, frames: frames.length, ready: !!recorder, width: crop ? crop.w : 0, height: crop ? crop.h : 0 };
    const key = JSON.stringify(st);
    if (key !== lastReport) { lastReport = key; api.state(st); }
  }
  setInterval(() => { if (!finished) reportState(); }, 1000);

  $('pause').addEventListener('click', () => setPaused(!paused));
  $('stop').addEventListener('click', stop);
  $('cancel').addEventListener('click', cancel);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancel(); });
  window.overlayApi.recorder.onInit(start);
  window.overlayApi.recorder.onCommand((cmd) => {
    if (cmd === 'stop') stop();
    else if (cmd === 'cancel') cancel();
    else if (cmd === 'pause') setPaused(true);
    else if (cmd === 'resume') setPaused(false);
    else if (cmd === 'toggle') setPaused(!paused);
  });
})();
