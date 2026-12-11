// 同机位两次安装叠看 —— 独立页 vanilla 实现（与主复核席 React 引擎同一坐标/性能约定）。
// 契约保持与复现原型一致：#position(0..1600)、#ratio(0..100)、#save、#evidence、
// #merged(640x360)，以及 window.overlayState() => { ready, pixels, paintCount, ... }。
const VIEW_W = 640;
const VIEW_H = 360;
const CENTER_X = VIEW_W / 2;
const CENTER_Y = VIEW_H / 2;
const STORE_KEY = 'finish-overlay-records-v1';

const el = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const loadImage = src =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.src = src;
    img.decode().then(() => resolve(img)).catch(reject);
  });

const landmarkShift = cal => {
  const n = Math.min(cal.old.length, cal.new.length);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += cal.new[i] - cal.old[i];
  return Math.round(sum / n);
};

const canvas = el('merged');
const ctx = canvas.getContext('2d', { alpha: false });
canvas.width = VIEW_W;
canvas.height = VIEW_H;

const ui = {
  position: el('position'),
  ratio: el('ratio'),
  save: el('save'),
  evidence: el('evidence'),
  status: el('status'),
  positionValue: el('positionValue'),
  ratioValue: el('ratioValue'),
  align: el('align'),
  points: el('points'),
  recordList: el('recordList'),
  recordCount: el('recordCount'),
};

const state = {
  manifest: null,
  calibration: null,
  oldImg: null,
  newImg: null,
  singleImg: null,
  singleFile: null,
  p: 0,
  ratio: 0.5,
  aligned: true,
  mode: 'dual',
  pointId: '',
  ready: false,
  paintCount: 0,
  lastPaintAt: 0,
  paintTimes: [],
  peakPixels: VIEW_W * VIEW_H,
  records: [],
  drag: null,
};

try {
  state.records = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
  if (!Array.isArray(state.records)) state.records = [];
} catch {
  state.records = [];
}

function shift() {
  return state.calibration ? landmarkShift(state.calibration) : 0;
}

function paint() {
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (state.mode === 'single') {
    if (state.singleImg) {
      const img = state.singleImg;
      const x = Math.round((canvas.width - img.naturalWidth) / 2);
      const y = Math.round((canvas.height - img.naturalHeight) / 2);
      ctx.drawImage(img, x, y);
    }
  } else if (state.oldImg && state.newImg) {
    const D = state.aligned ? shift() : 0;
    ctx.drawImage(state.oldImg, state.p, 0, VIEW_W, VIEW_H, 0, 0, VIEW_W, VIEW_H);
    ctx.globalAlpha = state.ratio;
    ctx.drawImage(state.newImg, state.p + D, 0, VIEW_W, VIEW_H, 0, 0, VIEW_W, VIEW_H);
    ctx.globalAlpha = 1;
    // 中心同点青色十字
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.beginPath();
    ctx.moveTo(CENTER_X - 16, CENTER_Y); ctx.lineTo(CENTER_X - 5, CENTER_Y);
    ctx.moveTo(CENTER_X + 5, CENTER_Y); ctx.lineTo(CENTER_X + 16, CENTER_Y);
    ctx.moveTo(CENTER_X, CENTER_Y - 16); ctx.lineTo(CENTER_X, CENTER_Y - 5);
    ctx.moveTo(CENTER_X, CENTER_Y + 5); ctx.lineTo(CENTER_X, CENTER_Y + 16);
    ctx.stroke();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#28e7ff';
    ctx.stroke();
    ctx.restore();
  }

  state.paintCount++;
  const now = performance.now();
  state.lastPaintAt = now;
  state.paintTimes.push(now);
  if (state.paintTimes.length > 4096) state.paintTimes.splice(0, state.paintTimes.length - 4096);
  state.peakPixels = Math.max(state.peakPixels, canvas.width * canvas.height);
}

function emitState() {
  window.overlayState = () => ({
    ready: state.ready,
    mode: state.mode,
    pointId: state.pointId,
    position: state.p,
    ratio: state.ratio,
    shift: shift(),
    aligned: state.aligned,
    paintCount: state.paintCount,
    lastPaintAt: state.lastPaintAt,
    pixels: state.peakPixels,
    budget: state.manifest
      ? Math.max(state.manifest.versions.old.width * state.manifest.versions.old.height,
                 state.manifest.versions.new.width * state.manifest.versions.new.height)
      : VIEW_W * VIEW_H,
    recordCount: state.records.length,
    paintTimes: [...state.paintTimes],
  });
}
window.overlayRecords = () => [...state.records];
window.__overlay = state;

function setPosition(p) {
  state.p = clamp(Math.round(p), Number(ui.position.min), Number(ui.position.max));
  if (ui.position.value !== String(state.p)) ui.position.value = String(state.p);
  ui.positionValue.textContent = String(state.p);
  paint();
  emitState();
}

function setRatio(r) {
  state.ratio = clamp(r, 0, 1);
  const v = Math.round(state.ratio * 100);
  ui.ratio.value = String(v);
  ui.ratioValue.textContent = `${v}%`;
  paint();
  emitState();
}

async function ensureSingleImage(pt) {
  const file = pt.file || '';
  if (state.singleFile === file && state.singleImg) return;
  state.singleFile = file;
  state.singleImg = await loadImage(file);
}

function selectPoint(id) {
  const pt = state.manifest.points.find(p => p.id === id);
  if (!pt) return;
  state.pointId = id;
  [...ui.points.querySelectorAll('button')].forEach(b => b.classList.toggle('active', b.dataset.id === id));
  if (pt.kind === 'single') {
    state.mode = 'single';
    ui.position.disabled = true;
    ui.ratio.disabled = true;
    ui.save.disabled = true;
    ui.align.disabled = true;
    ui.status.textContent = `「${pt.label}」缺少旧安装画面：仅保留单图查看，不能生成新旧叠看证据。`;
    ui.status.className = 'status warn';
    void ensureSingleImage(pt).then(() => paint());
  } else {
    state.mode = 'dual';
    state.singleImg = null;
    state.singleFile = null;
    ui.position.disabled = false;
    ui.ratio.disabled = false;
    ui.save.disabled = false;
    ui.align.disabled = false;
    state.p = clamp(pt.position ?? 0, Number(ui.position.min), Number(ui.position.max));
    ui.position.value = String(state.p);
    ui.positionValue.textContent = String(state.p);
    setRatio(state.ratio);
    const d = state.aligned ? shift() : 0;
    ui.status.textContent = `「${pt.label}」新旧两版齐备；已按两处固定地标对齐（新图相对旧图平移 ${d}px，黑边已排除）。`;
    ui.status.className = 'status';
    paint();
  }
  emitState();
}

function renderRecords() {
  ui.recordCount.textContent = String(state.records.length);
  if (!state.records.length) {
    ui.recordList.innerHTML = '<p class="hint">尚未写入同一点。</p>';
    return;
  }
  ui.recordList.innerHTML = '';
  for (const r of state.records) {
    const div = document.createElement('div');
    div.className = 'rec';
    div.dataset.recordId = r.id;
    div.innerHTML =
      `<strong>比赛帧 ${r.frame}</strong> · ${r.pointLabel}<br>` +
      `旧版原图像素 <code>[${r.same.old[0]}, ${r.same.old[1]}]</code> · ` +
      `新版原图像素 <code>[${r.same.new[0]}, ${r.same.new[1]}]</code>（对齐偏移 ${r.shift}px）`;
    const back = document.createElement('button');
    back.textContent = '回到叠看该点';
    back.style.margin = '.3rem .4rem 0 0';
    back.onclick = () => {
      if (!state.manifest.points.some(p => p.id === r.pointId && p.kind === 'dual')) return;
      ui.align.checked = r.aligned;
      state.aligned = r.aligned;
      selectPoint(r.pointId);
      setRatio(r.ratio);
      setPosition(r.position);
    };
    div.append(back);
    ui.recordList.append(div);
  }
}

function savePoint() {
  if (state.mode !== 'dual' || !state.manifest) return;
  const pt = state.manifest.points.find(p => p.id === state.pointId);
  if (!pt) return;
  const D = state.aligned ? shift() : 0;
  const rec = {
    id: `ov-${Date.now()}-${state.records.length + 1}`,
    createdAt: new Date().toISOString(),
    pointId: pt.id,
    frame: pt.frame,
    pointLabel: pt.label,
    position: state.p,
    ratio: state.ratio,
    shift: D,
    aligned: state.aligned,
    same: { old: [state.p + CENTER_X, CENTER_Y], new: [state.p + D + CENTER_X, CENTER_Y] },
    sourceFiles: { old: state.manifest.versions.old.file, new: state.manifest.versions.new.file },
  };
  state.records = [rec, ...state.records];
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state.records)); } catch { /* ignore */ }
  ui.evidence.textContent = JSON.stringify({ old: rec.same.old, new: rec.same.new });
  renderRecords();
  emitState();
}

// ---- 事件 ----
ui.position.addEventListener('input', () => setPosition(Number(ui.position.value)));
ui.position.addEventListener('change', () => { paint(); emitState(); });
ui.ratio.addEventListener('input', () => setRatio(Number(ui.ratio.value) / 100));
ui.ratio.addEventListener('change', () => { paint(); emitState(); });
ui.save.addEventListener('click', savePoint);
ui.align.addEventListener('change', () => {
  state.aligned = ui.align.checked;
  paint();
  emitState();
});

canvas.addEventListener('pointerdown', ev => {
  if (state.mode !== 'dual') return;
  const rect = canvas.getBoundingClientRect();
  state.drag = { pointerId: ev.pointerId, startX: ev.clientX, startP: state.p, scale: VIEW_W / Math.max(1, rect.width) };
  canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener('pointermove', ev => {
  if (!state.drag || ev.pointerId !== state.drag.pointerId) return;
  const dx = (ev.clientX - state.drag.startX) * state.drag.scale;
  setPosition(clamp(Math.round(state.drag.startP + dx), 0, Number(ui.position.max)));
});
const endDrag = ev => {
  if (!state.drag) return;
  if (ev.pointerId === state.drag.pointerId) {
    try { canvas.releasePointerCapture(ev.pointerId); } catch { /* noop */ }
  }
  state.drag = null;
  paint();
  emitState();
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

// ---- 启动 ----
Promise.all([
  fetch('timeline.json').then(r => r.json()),
  fetch('calibration.json').then(r => r.json()),
]).then(async ([manifest, calibration]) => {
  state.manifest = manifest;
  state.calibration = calibration;
  state.oldImg = await loadImage(manifest.versions.old.file);
  state.newImg = await loadImage(manifest.versions.new.file);
  for (const pt of manifest.points) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = pt.id;
    b.textContent = pt.label;
    b.onclick = () => selectPoint(pt.id);
    ui.points.append(b);
  }
  renderRecords();
  const first = manifest.points.find(p => p.kind === 'dual') ?? manifest.points[0];
  selectPoint(first.id);
  state.ready = true;
  paint();
  emitState();
}).catch(err => {
  ui.status.textContent = '叠看样本加载失败：' + (err?.message || err);
  ui.status.className = 'status warn';
  console.error(err);
});
