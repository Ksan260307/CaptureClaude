'use strict';
/* モーダル共通処理 + 注釈エディタ（ペン / 矩形 / 矢印 / テキスト / モザイク / トリミング） */

const Modal = {
  onClose: null,
  open(content, { wide = false, onClose = null } = {}) {
    const card = $('#modalCard');
    card.className = 'modal-card' + (wide ? ' wide' : '');
    card.innerHTML = '';
    card.append(content);
    hydrateIcons(card);
    $('#modal').classList.remove('hidden');
    this.onClose = onClose;
  },
  close() {
    if ($('#modal').classList.contains('hidden')) return;
    $('#modal').classList.add('hidden');
    $('#modalCard').innerHTML = '';
    const f = this.onClose; this.onClose = null;
    if (f) f();
  },
  isOpen() { return !$('#modal').classList.contains('hidden'); },
  head(title, extra) {
    return h('div', { class: 'modal-head' }, h('b', { text: title }), extra || null,
      h('button', { class: 'icon-btn', 'data-icon': 'x', title: '閉じる (Esc)', onclick: () => Modal.close() }));
  },
};

const COLORS = ['#e5484d', '#f5a524', '#12a594', '#3e63dd', '#8e4ec6', '#ffffff', '#111111'];
const WIDTHS = [{ v: 3, label: '細' }, { v: 6, label: '中' }, { v: 12, label: '太' }];

function openImageEditor(dataUrl, { title = '画像を編集', onSave } = {}) {
  let base = null;
  let ops = [];
  let undoStack = [], redoStack = [];
  let tool = 'rect', color = COLORS[0], width = 6;
  let drawing = null;

  const canvas = h('canvas');
  const ctx = canvas.getContext('2d');
  const stage = h('div', { class: 'ed-stage' }, canvas);
  const info = h('span', { class: 'ed-info' });

  const toolBtn = (name, ic, label) => h('button', {
    class: 'ed-tool' + (tool === name ? ' active' : ''), 'data-tool': name, 'data-icon': ic, title: label,
    onclick: () => { tool = name; $$('.ed-tool[data-tool]', bar).forEach(b => b.classList.toggle('active', b.dataset.tool === name)); },
  });
  const bar = h('div', { class: 'ed-toolbar' },
    toolBtn('pen', 'pencil', 'ペン (P)'), toolBtn('rect', 'square', '矩形 (R)'), toolBtn('arrow', 'arrow', '矢印 (A)'),
    toolBtn('text', 'type', 'テキスト (T)'), toolBtn('mosaic', 'grid', 'モザイク (M)'), toolBtn('crop', 'crop', 'トリミング (C)'),
    h('span', { class: 'sep' }),
    ...COLORS.map(c => h('button', {
      class: 'swatch' + (c === color ? ' active' : ''), style: { background: c }, title: c,
      onclick: (e) => { color = c; $$('.swatch', bar).forEach(s => s.classList.remove('active')); e.currentTarget.classList.add('active'); },
    })),
    h('span', { class: 'sep' }),
    ...WIDTHS.map(w => h('button', {
      class: 'ed-tool' + (w.v === width ? ' active' : ''), 'data-w': w.v, text: w.label, title: '太さ',
      onclick: () => { width = w.v; $$('[data-w]', bar).forEach(b => b.classList.toggle('active', Number(b.dataset.w) === w.v)); },
    })),
    h('span', { class: 'sep' }),
    h('button', { class: 'ed-tool', 'data-icon': 'undo', title: '元に戻す (Ctrl+Z)', onclick: () => undo() }),
    h('button', { class: 'ed-tool', 'data-icon': 'redo', title: 'やり直し (Ctrl+Y)', onclick: () => redo() }),
  );

  const foot = h('div', { class: 'modal-foot' }, info,
    h('button', { class: 'btn', 'data-icon': 'copy', text: 'コピー', onclick: async () => { await window.api.clipboard.writeImage(exportUrl()); toast('クリップボードにコピーしました', 'ok'); } }),
    h('button', { class: 'btn', text: 'キャンセル', onclick: () => Modal.close() }),
    h('button', { class: 'btn primary', 'data-icon': 'check', text: '適用', onclick: () => { const url = exportUrl(); Modal.close(); if (onSave) onSave(url); } }),
  );
  const root = h('div', { class: 'editor' }, Modal.head(title), bar, stage, foot);

  function snapshot() { undoStack.push({ base, ops: ops.slice() }); if (undoStack.length > 60) undoStack.shift(); redoStack = []; }
  function undo() { if (!undoStack.length) return; redoStack.push({ base, ops: ops.slice() }); const s = undoStack.pop(); setBase(s.base); ops = s.ops; render(); }
  function redo() { if (!redoStack.length) return; undoStack.push({ base, ops: ops.slice() }); const s = redoStack.pop(); setBase(s.base); ops = s.ops; render(); }
  function setBase(img) {
    base = img;
    if (canvas.width !== img.width || canvas.height !== img.height) { canvas.width = img.width; canvas.height = img.height; }
    info.textContent = `${img.width} × ${img.height}px`;
  }

  function drawArrow(c, x1, y1, x2, y2, w) {
    const ang = Math.atan2(y2 - y1, x2 - x1), head = Math.max(12, w * 3.2);
    c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2 - Math.cos(ang) * head * 0.6, y2 - Math.sin(ang) * head * 0.6); c.stroke();
    c.beginPath(); c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(ang - Math.PI / 7), y2 - head * Math.sin(ang - Math.PI / 7));
    c.lineTo(x2 - head * Math.cos(ang + Math.PI / 7), y2 - head * Math.sin(ang + Math.PI / 7));
    c.closePath(); c.fill();
  }
  function mosaic(c, x, y, w, hh) {
    const rx = Math.round(Math.min(x, x + w)), ry = Math.round(Math.min(y, y + hh));
    const rw = Math.round(Math.abs(w)), rh = Math.round(Math.abs(hh));
    if (rw < 2 || rh < 2) return;
    const block = Math.max(6, Math.round(Math.min(canvas.width, canvas.height) / 60));
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.ceil(rw / block)); tmp.height = Math.max(1, Math.ceil(rh / block));
    const t = tmp.getContext('2d');
    t.drawImage(canvas, rx, ry, rw, rh, 0, 0, tmp.width, tmp.height);
    c.save(); c.imageSmoothingEnabled = false;
    c.drawImage(tmp, 0, 0, tmp.width, tmp.height, rx, ry, rw, rh);
    c.restore();
  }
  function drawOp(op) {
    ctx.save();
    ctx.strokeStyle = op.color; ctx.fillStyle = op.color; ctx.lineWidth = op.width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (op.type === 'pen') {
      ctx.beginPath();
      op.points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    } else if (op.type === 'rect') {
      ctx.strokeRect(op.x, op.y, op.w, op.h);
    } else if (op.type === 'arrow') {
      drawArrow(ctx, op.x, op.y, op.x + op.w, op.y + op.h, op.width);
    } else if (op.type === 'mosaic') {
      mosaic(ctx, op.x, op.y, op.w, op.h);
    } else if (op.type === 'text') {
      const size = Math.max(14, op.width * 4);
      ctx.font = `600 ${size}px "Segoe UI", "Yu Gothic UI", sans-serif`;
      ctx.textBaseline = 'top';
      ctx.lineWidth = Math.max(2, size / 7);
      ctx.strokeStyle = op.color === '#ffffff' ? '#111' : '#fff';
      op.text.split('\n').forEach((line, i) => { ctx.strokeText(line, op.x, op.y + i * size * 1.25); ctx.fillText(line, op.x, op.y + i * size * 1.25); });
    } else if (op.type === 'crop') {
      ctx.fillStyle = 'rgba(0,0,0,.45)';
      const x = Math.min(op.x, op.x + op.w), y = Math.min(op.y, op.y + op.h), w = Math.abs(op.w), hh = Math.abs(op.h);
      ctx.fillRect(0, 0, canvas.width, y); ctx.fillRect(0, y + hh, canvas.width, canvas.height - y - hh);
      ctx.fillRect(0, y, x, hh); ctx.fillRect(x + w, y, canvas.width - x - w, hh);
      ctx.setLineDash([8, 6]); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, hh);
    }
    ctx.restore();
  }
  function render(preview) {
    if (!base) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(base, 0, 0);
    ops.forEach(drawOp);
    if (preview) drawOp(preview);
  }
  function exportUrl() { render(); return canvas.toDataURL('image/png'); }

  function pos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
  }

  async function applyCrop(op) {
    const x = Math.round(Math.max(0, Math.min(op.x, op.x + op.w))), y = Math.round(Math.max(0, Math.min(op.y, op.y + op.h)));
    const w = Math.round(Math.min(canvas.width - x, Math.abs(op.w))), hh = Math.round(Math.min(canvas.height - y, Math.abs(op.h)));
    if (w < 4 || hh < 4) { render(); return; }
    render();
    const tmp = document.createElement('canvas'); tmp.width = w; tmp.height = hh;
    tmp.getContext('2d').drawImage(canvas, x, y, w, hh, 0, 0, w, hh);
    const img = await loadImage(tmp.toDataURL('image/png'));
    snapshot();
    ops = [];
    setBase(img);
    render();
  }

  function placeText(p, clientX, clientY) {
    const sr = stage.getBoundingClientRect();
    const input = h('textarea', { class: 'ed-text', rows: 1, style: { left: (clientX - sr.left + stage.scrollLeft) + 'px', top: (clientY - sr.top + stage.scrollTop) + 'px', color } });
    stage.append(input);
    setTimeout(() => input.focus(), 0);
    let committed = false;
    const commit = () => {
      if (committed) return; committed = true;
      const text = input.value.trim();
      input.remove();
      if (!text) return;
      snapshot();
      ops.push({ type: 'text', x: p.x, y: p.y, text, color, width });
      render();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { committed = true; input.remove(); }
    });
    input.addEventListener('blur', commit);
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const p = pos(e);
    if (tool === 'text') { e.preventDefault(); placeText(p, e.clientX, e.clientY); return; }
    canvas.setPointerCapture(e.pointerId);
    drawing = tool === 'pen' ? { type: 'pen', points: [p], color, width } : { type: tool, x: p.x, y: p.y, w: 0, h: 0, color, width };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pos(e);
    if (drawing.type === 'pen') drawing.points.push(p);
    else { drawing.w = p.x - drawing.x; drawing.h = p.y - drawing.y; }
    render(drawing);
  });
  canvas.addEventListener('pointerup', () => {
    if (!drawing) return;
    const op = drawing; drawing = null;
    if (op.type === 'crop') { applyCrop(op); return; }
    if (op.type !== 'pen' && Math.abs(op.w) < 3 && Math.abs(op.h) < 3) { render(); return; }
    if (op.type === 'rect' || op.type === 'mosaic') { op.x = Math.min(op.x, op.x + op.w); op.y = Math.min(op.y, op.y + op.h); op.w = Math.abs(op.w); op.h = Math.abs(op.h); }
    snapshot();
    ops.push(op);
    render();
  });

  const keyHandler = (e) => {
    if (!Modal.isOpen() || e.target.tagName === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); undo(); }
    else if ((e.ctrlKey || e.metaKey) && (k === 'y' || (e.shiftKey && k === 'z'))) { e.preventDefault(); redo(); }
    else if (!e.ctrlKey && !e.metaKey) {
      const map = { p: 'pen', r: 'rect', a: 'arrow', t: 'text', m: 'mosaic', c: 'crop' };
      if (map[k]) { tool = map[k]; $$('.ed-tool[data-tool]', bar).forEach(b => b.classList.toggle('active', b.dataset.tool === tool)); }
    }
  };
  window.addEventListener('keydown', keyHandler);

  Modal.open(root, { wide: true, onClose: () => window.removeEventListener('keydown', keyHandler) });
  loadImage(dataUrl).then(img => { setBase(img); render(); }).catch(e => toast(e.message, 'error'));
}
