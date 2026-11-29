'use strict';
(() => {
  const bg = document.getElementById('bg');
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  const sizeEl = document.getElementById('size');
  const modeEl = document.getElementById('mode');
  let W = window.innerWidth, H = window.innerHeight;
  let start = null, cur = null, mouse = null, done = false;

  function resize() {
    W = window.innerWidth; H = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    c.width = W * dpr; c.height = H * dpr; c.style.width = W + 'px'; c.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  function rect() {
    if (!start || !cur) return null;
    const x = Math.max(0, Math.min(start.x, cur.x)), y = Math.max(0, Math.min(start.y, cur.y));
    const x2 = Math.min(W, Math.max(start.x, cur.x)), y2 = Math.min(H, Math.max(start.y, cur.y));
    return { x, y, width: x2 - x, height: y2 - y };
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    const r = rect();
    if (r && r.width > 0 && r.height > 0) {
      ctx.fillRect(0, 0, W, r.y);
      ctx.fillRect(0, r.y + r.height, W, H - r.y - r.height);
      ctx.fillRect(0, r.y, r.x, r.height);
      ctx.fillRect(r.x + r.width, r.y, W - r.x - r.width, r.height);
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.setLineDash([]);
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.width - 1, r.height - 1);
      ctx.strokeStyle = 'rgba(108,92,231,.95)'; ctx.setLineDash([6, 4]);
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.width - 1, r.height - 1);
      ctx.setLineDash([]);
      // ハンドル
      ctx.fillStyle = '#fff';
      for (const [hx, hy] of [[r.x, r.y], [r.x + r.width, r.y], [r.x, r.y + r.height], [r.x + r.width, r.y + r.height]]) ctx.fillRect(hx - 3, hy - 3, 6, 6);
      sizeEl.style.display = 'block';
      sizeEl.textContent = `${Math.round(r.width)} × ${Math.round(r.height)}`;
      const ly = r.y > 28 ? r.y - 26 : r.y + 6;
      sizeEl.style.left = Math.min(W - 110, r.x) + 'px';
      sizeEl.style.top = ly + 'px';
    } else {
      ctx.fillRect(0, 0, W, H);
      if (mouse) {
        // 十字線
        ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(0, mouse.y + 0.5); ctx.lineTo(W, mouse.y + 0.5); ctx.moveTo(mouse.x + 0.5, 0); ctx.lineTo(mouse.x + 0.5, H); ctx.stroke();
        ctx.setLineDash([]);
        sizeEl.style.display = 'block';
        sizeEl.textContent = `${Math.round(mouse.x)}, ${Math.round(mouse.y)}`;
        sizeEl.style.left = Math.min(W - 90, mouse.x + 14) + 'px';
        sizeEl.style.top = Math.min(H - 30, mouse.y + 14) + 'px';
      } else sizeEl.style.display = 'none';
    }
  }

  function finish(payload) {
    if (done) return;
    done = true;
    window.overlayApi.done(payload);
  }

  window.addEventListener('resize', resize);
  window.addEventListener('mousedown', (e) => {
    if (e.button === 2) { finish({ cancel: true }); return; }
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY }; cur = { ...start }; draw();
  });
  window.addEventListener('mousemove', (e) => {
    mouse = { x: e.clientX, y: e.clientY };
    if (start) cur = { ...mouse };
    draw();
  });
  window.addEventListener('mouseup', (e) => {
    if (!start || e.button !== 0) return;
    cur = { x: e.clientX, y: e.clientY };
    const r = rect();
    if (!r || r.width < 6 || r.height < 6) { start = null; cur = null; draw(); return; }
    finish({ rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } });
  });
  window.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finish({ cancel: true });
    else if (e.key === 'Enter') finish({ rect: { x: 0, y: 0, width: W, height: H } });
  });

  window.overlayApi.onInit((p) => {
    bg.src = p.image;
    const labels = { image: '画像モード', video: '映像モード（録画）', live: 'ライブ監視の範囲' };
    modeEl.textContent = labels[p.mode] || p.mode;
    modeEl.className = 'mode ' + p.mode;
    resize();
  });
  resize();
})();
