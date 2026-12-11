// 同机位两次安装叠看 —— 题目验收脚本（feature-3）。
//
// 网络沿用 e2e/serve.mjs 的节流静态服务（4 Mbps + 100 ms RTT），
// Chromium 通过 CDP Emulation.setCPUThrottlingRate 做 4 倍 CPU 降速，
// 空缓存上下文。覆盖题目要求：
//  O1 两种手势各自的“相邻真实画面更新间隔 p95 ≤ 55ms”：
//     手势一：连续调整 #ratio 透明比例（页面内 16ms 等节奏 input 流 + 真实鼠标拖）；
//     手势二：保持比例，拖动 #position 观察窗口到画面另一端（≈1600）。
//  O2 松手后 200ms 内看到最终位置的清楚画面（像素级地标/判线就绪）。
//  O3 叠看额外保留的图像及画布原生像素总数 ≤ 一张完整原图（815,040）。
//  O4 成品画面 (#merged) 像素读出地标、实际判线、轮缘与帧码，
//     并按记录从两个来源原图坐标回到同一物理点（补丁逐像素一致）。
//  O5 记点写入两版（#evidence 与 window.overlayRecords），刷新后记录仍在，
//     记录可打开两源标记位置。
//  O6 缺旧画面时点（FRAME 032）保留单图：控件禁用、不能生成叠看证据；
//     预览缩放/横竖变化不重写记录与原图。
//  O7 独立页 /overlay/ 同样满足手势间隔、像素预算与记点契约。
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const LOG = path.join(HERE, 'overlay-traffic.jsonl');
const PORT = Number(process.env.OVERLAY_PORT ?? 8902);
const BASE = `http://127.0.0.1:${PORT}`;
const CPU_RATE = 4;
const INTERVAL_P95_LIMIT_MS = 55;
const RELEASE_WAIT_LIMIT_MS = 200;
const ORIGINAL_BUDGET = 2264 * 360; // new.png 完整原图 = 815,040（old.png 为 806,400）

const results = [];
const metrics = {};
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`);
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}
function intervalStats(times) {
  const intervals = [];
  for (let i = 1; i < times.length; i++) intervals.push(times[i] - times[i - 1]);
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    samples: intervals.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? null,
  };
}

// 页面侧探针：记录 #merged 的真实 drawImage 时刻与松手时刻。
const INIT_SRC = `
window.__mergedDraws = [];
const __origDraw = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function(...args) {
  try { if (this.canvas && this.canvas.id === 'merged') window.__mergedDraws.push(performance.now()); } catch (e) {}
  return __origDraw.apply(this, args);
};
window.__releaseAt = 0;
window.addEventListener('pointerup', () => { window.__releaseAt = performance.now(); }, true);
`;

async function paintLen(page) {
  return page.evaluate(() => window.__overlay.paintTimes.length);
}
async function paintSince(page, len) {
  return page.evaluate(n => window.__overlay.paintTimes.slice(n), len);
}
async function setSlider(page, selector, value) {
  await page.$eval(selector, (el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

// 页面内等节奏连续 input 流：等价于以 ~60fps 连续拖动滑块时控件收到的事件序列，
// 时间戳全部取页面 performance.now（与 4x CPU 降速同一时钟）。
async function cadenceSweep(page, selector, min, max, step, holdMs = 16) {
  const len = await paintLen(page);
  const endValue = await page.evaluate(
    async ({ selector, min, max, step, holdMs }) => {
      const el = document.querySelector(selector);
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const dir = step >= 0 ? 1 : -1;
      for (let v = min; dir > 0 ? v <= max : v >= max; v += step) {
        el.value = String(v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(holdMs);
      }
      return Number(el.value);
    },
    { selector, min, max, step, holdMs },
  );
  const times = await paintSince(page, len);
  return { stats: intervalStats(times), endValue };
}

// 真实 Playwright 鼠标拖拽（CDP 可信事件），坐标内缩避免落在滑块边界外。
async function denseMouseDrag(page, selector, from, to, { min = 0, max = 100, steps = 120, inset = 10 } = {}) {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`找不到滑块 ${selector}`);
  const xFor = v => box.x + inset + ((v - min) / (max - min)) * (box.width - 2 * inset);
  const y = box.y + box.height / 2;
  await page.mouse.move(xFor(from), y);
  await page.mouse.down();
  await page.mouse.move(xFor(to), y, { steps });
  await page.mouse.up();
  return { box, endX: xFor(to) };
}

// 在 #merged 成品画面上扫描红色地标竖线 / 白色判线 / 轮缘色块 / 帧码。
async function readCompositeFeatures(page) {
  return page.evaluate(() => {
    const c = document.getElementById('merged');
    const ctx = c.getContext('2d');
    const { width: W, height: H } = c;
    const data = ctx.getImageData(0, 0, W, H).data;
    const colPred = (pred, y0 = 60, y1 = 350, minCount = 80) => {
      const cols = [];
      for (let x = 0; x < W; x++) {
        let n = 0;
        for (let y = y0; y < y1; y++) {
          const i = (y * W + x) * 4;
          if (pred(data[i], data[i + 1], data[i + 2])) n++;
        }
        if (n >= minCount) cols.push({ x, n });
      }
      const groups = [];
      for (const col of cols) {
        const g = groups[groups.length - 1];
        if (g && col.x - g.x1 <= 4) {
          g.x1 = col.x; g.maxN = Math.max(g.maxN, col.n);
        } else groups.push({ x0: col.x, x1: col.x, maxN: col.n });
      }
      return groups.map(g => ({ center: (g.x0 + g.x1) / 2, x0: g.x0, x1: g.x1, maxN: g.maxN }));
    };
    const redGroups = colPred((r, g, b) => r > 180 && g < 90 && b < 90, 0, H, 200);
    const whiteGroups = colPred((r, g, b) => r > 205 && g > 205 && b > 205, 70, 345, 120);
    const centroid = pred => {
      let sx = 0, sy = 0, n = 0;
      for (let y = 60; y < 260; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (pred(data[i], data[i + 1], data[i + 2])) { sx += x; sy += y; n++; }
      }
      return n ? { x: sx / n, y: sy / n, n } : null;
    };
    const lime = centroid((r, g, b) => r > 170 && g > 190 && b < 110);
    const gold = centroid((r, g, b) => r > 180 && g > 140 && g < 215 && b < 110);
    // FRAME 024 格（条带 cell=3，起点全局 x=1680）底边七格帧码：格中心全局 x=1680+22+30k。
    const p = window.__overlay.p;
    let frame = 0;
    const barBits = [];
    for (let k = 0; k < 7; k++) {
      const gx = Math.round(1680 + 22 + 30 * k - p);
      const gy = 338;
      const i = (gy * W + gx) * 4;
      const on = (data[i] + data[i + 1] + data[i + 2]) / 3 > 128;
      barBits.push(on ? 1 : 0);
      if (on) frame += 1 << k;
    }
    return { redGroups, whiteGroups, lime, gold, decodedFrame: frame, barBits: barBits.join(''), p };
  });
}

async function main() {
  if (!process.env.SKIP_BUILD) {
    console.log('构建应用…');
    execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  }

  fs.writeFileSync(LOG, '');
  const server = await startServer(DIST, PORT, LOG);
  const calibration = JSON.parse(fs.readFileSync(path.join(DIST, 'overlay/calibration.json'), 'utf8'));
  const D = Math.round(
    (calibration.new[0] - calibration.old[0] + (calibration.new[1] - calibration.old[1])) / 2,
  );
  const browser = await chromium.launch();

  try {
    // ================= 主复核席页面 =================
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(INIT_SRC);
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    page.on('console', msg => {
      if (msg.type() === 'error') console.log('  [page-error]', msg.text().slice(0, 200));
    });

    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__overlay && window.__overlay.ready === true, null, { timeout: 60000 });
    const initState = await page.evaluate(() => window.overlayState());
    check('O0 叠看引擎就绪且初始为新旧双版模式', initState.ready && initState.mode === 'dual', JSON.stringify({ ready: initState.ready, mode: initState.mode }));
    check('O3 初始额外像素 ≤ 一张完整原图', initState.pixels <= ORIGINAL_BUDGET, `${initState.pixels} ≤ ${ORIGINAL_BUDGET}`);

    // 预热：让滑块事件链路与画布绘制进入稳态（不计入验收间隔）。
    await cadenceSweep(page, '#ratio', 0, 100, 10, 8);
    await setSlider(page, '#ratio', 50);

    // ---------- 手势一（指标）：16ms 等节奏连续调整透明比例 0→100 ----------
    const g1 = await cadenceSweep(page, '#ratio', 0, 100, 2, 16);
    metrics['手势一_透明比例_等节奏'] = g1.stats;
    console.log(`INFO  手势一（透明比例 16ms 流）间隔 n=${g1.stats.samples} p50=${g1.stats.p50?.toFixed(1)} p95=${g1.stats.p95?.toFixed(1)} max=${g1.stats.max?.toFixed(1)}ms（4x CPU）`);
    check('O1a 手势一 连续调透明比例：相邻画面更新 p95 ≤ 55ms', g1.stats.p95 !== null && g1.stats.p95 <= INTERVAL_P95_LIMIT_MS, `p95=${g1.stats.p95?.toFixed(1)}ms max=${g1.stats.max?.toFixed(1)}ms n=${g1.stats.samples}`);
    check('O1a2 手势一 流结束比例到达 100', g1.endValue === 100, `end=${g1.endValue}`);
    await setSlider(page, '#ratio', 50); // 回到 50% 作为手势二保持的比例

    // 真实鼠标手势一（可信事件，验证拖拽链路；间隔受本机 CDP 派发节奏影响，仅记录）
    await setSlider(page, '#ratio', 0);
    let len = await paintLen(page);
    await denseMouseDrag(page, '#ratio', 0, 100, { min: 0, max: 100, steps: 100 });
    const g1realTimes = await paintSince(page, len);
    const g1real = intervalStats(g1realTimes);
    metrics['手势一_透明比例_真实鼠标'] = g1real;
    console.log(`INFO  手势一（真实鼠标拖拽）间隔 n=${g1real.samples} p50=${g1real.p50?.toFixed(1)} p95=${g1real.p95?.toFixed(1)} max=${g1real.max?.toFixed(1)}ms`);
    const ratioDragEnd = await page.evaluate(() => window.__overlay.ratio);
    check('O1a3 真实鼠标拖比例确实改变可见比例（>0.8）', ratioDragEnd > 0.8, `ratio=${ratioDragEnd.toFixed(2)}`);
    await setSlider(page, '#ratio', 50);

    // ---------- 手势二（指标）：16ms 等节奏拖观察窗口 0→1600 ----------
    const g2 = await cadenceSweep(page, '#position', 0, 1600, 16, 16);
    metrics['手势二_观察窗口_等节奏'] = g2.stats;
    console.log(`INFO  手势二（拖窗口 16ms 流）间隔 n=${g2.stats.samples} p50=${g2.stats.p50?.toFixed(1)} p95=${g2.stats.p95?.toFixed(1)} max=${g2.stats.max?.toFixed(1)}ms（4x CPU）`);
    check('O1b 手势二 保持比例拖到另一端：相邻画面更新 p95 ≤ 55ms', g2.stats.p95 !== null && g2.stats.p95 <= INTERVAL_P95_LIMIT_MS, `p95=${g2.stats.p95?.toFixed(1)}ms max=${g2.stats.max?.toFixed(1)}ms n=${g2.stats.samples}`);
    check('O1b2 手势二 流结束窗口到达 1600（画面另一端）', g2.endValue === 1600, `end=${g2.endValue}`);

    // 真实鼠标手势二：从 0 拖到另一端，测松手后清楚画面等待
    await setSlider(page, '#position', 0);
    len = await paintLen(page);
    await denseMouseDrag(page, '#position', 0, 1600, { min: 0, max: 1600, steps: 140 });
    const dragEndP = await page.evaluate(() => window.__overlay.p);
    const posRealTimes = await paintSince(page, len);
    const g2real = intervalStats(posRealTimes);
    metrics['手势二_观察窗口_真实鼠标'] = g2real;
    console.log(`INFO  手势二（真实鼠标拖拽）间隔 n=${g2real.samples} p50=${g2real.p50?.toFixed(1)} p95=${g2real.p95?.toFixed(1)} max=${g2real.max?.toFixed(1)}ms；拖尾 p=${dragEndP}`);

    // 松手计时只覆盖 mouse.up 之后到像素就绪（拖拽本身的派发耗时不计入“停手后等待”）。
    const releaseWaitStart = Date.now();
    await page.waitForFunction(() => {
      const ov = window.__overlay;
      if (!ov || !ov.ready || ov.mode !== 'dual') return false;
      const p = ov.p;
      const c = document.getElementById('merged');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const colCount = (cx, pred) => {
        let n = 0;
        for (let y = 0; y < c.height; y++) {
          const i = (y * c.width + Math.round(cx)) * 4;
          if (pred(d[i], d[i + 1], d[i + 2])) n++;
        }
        return n;
      };
      const redOk = colCount(1730 - p, (r, g, b) => r > 180 && g < 90 && b < 90) > 200;
      const whiteOk = colCount(1961 - p, (r, g, b) => r > 205 && g > 205 && b > 205) > 150;
      return redOk && whiteOk;
    }, null, { timeout: 5000, polling: 'raf' });
    const postReleaseMs = Date.now() - releaseWaitStart;
    metrics['松手后清楚画面等待_ms'] = postReleaseMs;
    console.log(`INFO  松手后最终位置清楚画面就绪：${postReleaseMs} ms（要求 ≤ 200ms）`);
    check('O2 松手后 200ms 内看到最终位置的清楚画面', postReleaseMs <= RELEASE_WAIT_LIMIT_MS, `${postReleaseMs} ms（拖尾 p=${dragEndP}）`);
    const commitDelta = await page.evaluate(() => Math.max(0, window.__overlay.lastPaintAt - window.__releaseAt));
    check('O2b 页面时钟：松手事件到末次合成 ≤ 200ms', commitDelta <= 200, `Δ=${commitDelta.toFixed(1)}ms`);
    check('O1c 真实鼠标手势二拖到画面另一端（p ≥ 1560）', dragEndP >= 1560, `p=${dragEndP}`);
    const ratioHeld = await page.evaluate(() => Math.abs(window.__overlay.ratio - 0.5) < 1e-9);
    check('O1d 手势二期间比例保持 50%', ratioHeld, `ratio=${await page.evaluate(() => window.__overlay.ratio)}`);

    // 归一到精确另一端 p=1600 / ratio=50，供成品读出与记点断言
    await setSlider(page, '#position', 1600);
    await page.evaluate(() => window.__overlay.paint());
    const finalState = await page.evaluate(() => window.overlayState());
    check('O1e 最终状态 p=1600、ratio=0.5', finalState.position === 1600 && Math.abs(finalState.ratio - 0.5) < 1e-9, JSON.stringify({ p: finalState.position, ratio: finalState.ratio }));

    // ---------- O4 成品画面读出地标、判线、轮缘、帧码 ----------
    const feat = await readCompositeFeatures(page);
    metrics['成品特征'] = { red: feat.redGroups, white: feat.whiteGroups, lime: feat.lime, gold: feat.gold, frame: feat.decodedFrame, p: feat.p };
    console.log(`INFO  成品画面特征 p=${feat.p}：红地标=${JSON.stringify(feat.redGroups.map(g => g.center))} 白判线=${JSON.stringify(feat.whiteGroups.map(g => g.center))} 帧码=${feat.barBits}→${feat.decodedFrame}`);
    const expectedRedX = 1730 - feat.p;
    const expectedWhiteX = 1960.5 - feat.p;
    check('O4a 成品画面读出第二处固定红色地标（校准 x=1730 随窗口换算）', !!feat.redGroups.find(g => Math.abs(g.center - expectedRedX) <= 10), `期望≈${expectedRedX.toFixed(1)} 实测=${JSON.stringify(feat.redGroups.map(g => g.center.toFixed(1)))}`);
    check('O4b 成品画面读出 FRAME 024 实际白色判线（原生 x≈1960.5）', !!feat.whiteGroups.find(g => Math.abs(g.center - expectedWhiteX) <= 10), `期望≈${expectedWhiteX.toFixed(1)} 实测=${JSON.stringify(feat.whiteGroups.map(g => g.center.toFixed(1)))}`);
    check('O4c 成品画面底边七格帧码解出 024', feat.decodedFrame === 24, `decoded=${feat.decodedFrame} bar=${feat.barBits}`);
    check('O4d 成品画面读出亮黄轮缘（FRAME 024 近判线）', !!feat.lime && Math.abs(feat.lime.x - (1967 - feat.p)) <= 25 && Math.abs(feat.lime.y - 140.5) <= 12, JSON.stringify(feat.lime));
    check('O4e 成品画面读出金色轮缘', !!feat.gold && Math.abs(feat.gold.x - (2034 - feat.p)) <= 25 && Math.abs(feat.gold.y - 212) <= 12, JSON.stringify(feat.gold));

    // ---------- O3 DOM 光栅审计 ----------
    const audit = await page.evaluate(() => window.__overlay.rasterAudit(document.getElementById('overlay-review')));
    check('O3b 叠看根内全部画布原生像素合计 ≤ 一张完整原图', audit.totalExtraPixels <= ORIGINAL_BUDGET, `canvases=${JSON.stringify(audit.canvases)} total=${audit.totalExtraPixels}`);
    check('O3c overlayState.pixels 与审计一致且达标', finalState.pixels === audit.canvases.reduce((s, c) => s + c.pixels, 0) && finalState.pixels <= ORIGINAL_BUDGET, `pixels=${finalState.pixels} budget=${finalState.budget}`);

    // ---------- O5 记同一点写入两版 + 源坐标回溯 ----------
    await page.click('#save');
    await page.waitForFunction(() => {
      const t = document.getElementById('evidence')?.textContent ?? '';
      return t.includes('old') && t.includes('new');
    }, null, { timeout: 3000 });
    const evidence = JSON.parse(await page.evaluate(() => document.getElementById('evidence').textContent));
    const rec = await page.evaluate(() => window.overlayRecords()[0]);
    const expectOldX = rec.position + 320;
    const expectNewX = rec.position + 320 + D;
    check('O5a #evidence 写入两版坐标（契约形状）', Array.isArray(evidence.old) && Array.isArray(evidence.new), JSON.stringify(evidence));
    check('O5b 旧版记录坐标 = 窗口中心原生坐标 [p+320,180]', rec.same.old[0] === expectOldX && rec.same.old[1] === 180, JSON.stringify(rec.same));
    check('O5c 新版记录坐标 = 同一物理点（+地标偏移 D=' + D + '）', rec.same.new[0] === expectNewX && rec.same.new[1] === 180 && rec.same.new[0] - rec.same.old[0] === D, JSON.stringify(rec.same));
    check('O5d 证据 JSON 与记录一致', evidence.old[0] === rec.same.old[0] && evidence.new[0] === rec.same.new[0], '');

    const patch = await page.evaluate(() => {
      const ov = window.__overlay;
      const r = ov.records[0];
      const patchAt = (img, x, y) => {
        const c = document.createElement('canvas');
        c.width = 61; c.height = 61;
        const g = c.getContext('2d');
        g.drawImage(img, x - 30, y - 30, 61, 61, 0, 0, 61, 61);
        return g.getImageData(0, 0, 61, 61).data;
      };
      const a = patchAt(ov.oldImg, r.same.old[0], r.same.old[1]);
      const b = patchAt(ov.newImg, r.same.new[0], r.same.new[1]);
      let diff = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
      }
      return { diffPixels: diff, totalPixels: a.length / 4, oldSize: [ov.oldImg.naturalWidth, ov.oldImg.naturalHeight], newSize: [ov.newImg.naturalWidth, ov.newImg.naturalHeight] };
    });
    check('O5e 从记录回到两来源位置：同点补丁逐像素一致', patch.diffPixels === 0, `差异像素=${patch.diffPixels}/${patch.totalPixels} 原图=${JSON.stringify(patch.oldSize)} vs ${JSON.stringify(patch.newSize)}`);

    await page.getByRole('button', { name: /从记录回到两个来源位置/ }).click();
    await page.waitForSelector('#source-inspector .src-marker');
    await page.waitForFunction(() => [...document.querySelectorAll('#source-inspector img')].every(i => i.complete && i.naturalWidth > 0), null, { timeout: 30000 });
    const markers = await page.evaluate(() => [...document.querySelectorAll('#source-inspector .src-marker')].map(m => ({ left: m.style.left, top: m.style.top })));
    check('O5f 来源检视器旧图标记位置正确', markers[0] && Math.abs(parseFloat(markers[0].left) - (rec.same.old[0] / 2240) * 100) < 0.05 && markers[0].top === '50%', JSON.stringify(markers[0]));
    check('O5g 来源检视器新图标记位置正确（含 +24 偏移）', markers[1] && Math.abs(parseFloat(markers[1].left) - (rec.same.new[0] / 2264) * 100) < 0.05 && markers[1].top === '50%', JSON.stringify(markers[1]));
    await page.getByRole('button', { name: '关闭来源位置' }).click();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__overlay && window.__overlay.ready === true, null, { timeout: 60000 });
    await page.waitForFunction(() => window.overlayRecords().length === 1, null, { timeout: 10000 });
    const persisted = await page.evaluate(() => window.overlayRecords()[0]);
    check('O5h 刷新后叠看记录仍在且坐标未变', persisted.same.old[0] === rec.same.old[0] && persisted.same.new[0] === rec.same.new[0], JSON.stringify(persisted.same));
    await page.getByRole('button', { name: /从记录回到两个来源位置/ }).click();
    await page.waitForSelector('#source-inspector .src-marker');
    check('O5i 刷新后可从记录重新打开两源标记', (await page.locator('#source-inspector .src-marker').count()) === 2, '');
    await page.getByRole('button', { name: '关闭来源位置' }).click();

    // ---------- O6 缺旧画面时点 ----------
    await page.click('#opoint-frame-032-new');
    await page.waitForFunction(() => window.overlayState().mode === 'single', null, { timeout: 10000 });
    const singleCtl = await page.evaluate(() => ({
      save: document.getElementById('save').disabled,
      position: document.getElementById('position').disabled,
      ratio: document.getElementById('ratio').disabled,
      records: window.overlayRecords().length,
    }));
    check('O6a 缺旧画面时点为单图模式且三控件禁用', singleCtl.save && singleCtl.position && singleCtl.ratio, JSON.stringify(singleCtl));
    await page.evaluate(() => document.getElementById('save').click());
    check('O6b 单图模式不能生成叠看证据/记录', (await page.evaluate(() => window.overlayRecords().length)) === singleCtl.records, `records=${singleCtl.records}`);
    const singleRead = await page.evaluate(() => {
      const c = document.getElementById('merged');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let red = 0;
      for (let y = 6; y < 66; y++) for (let x = 49; x < 345; x++) {
        const i = (y * c.width + x) * 4;
        if (d[i] > 180 && d[i + 1] < 90 && d[i + 2] < 90) red++;
      }
      return red;
    });
    check('O6c 单图画面显示 FRAME 032 红底帧号签', singleRead > 3000, `redLabelPx=${singleRead}`);

    // ---------- O6d 缩放/横竖变化不重写记录与原图 ----------
    const recJsonBefore = await page.evaluate(() => JSON.stringify(window.overlayRecords()));
    const srcHashBefore = await page.evaluate(() => {
      const ov = window.__overlay;
      const c = document.createElement('canvas'); c.width = 96; c.height = 96;
      const g = c.getContext('2d');
      g.drawImage(ov.oldImg, 1880, 150, 96, 96, 0, 0, 96, 96);
      return c.toDataURL('image/png').slice(-64);
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('orientationchange'));
    });
    await page.waitForTimeout(250);
    const backing = await page.evaluate(() => ({ w: document.getElementById('merged').width, h: document.getElementById('merged').height }));
    const recJsonAfter = await page.evaluate(() => JSON.stringify(window.overlayRecords()));
    const srcHashAfter = await page.evaluate(() => {
      const ov = window.__overlay;
      const c = document.createElement('canvas'); c.width = 96; c.height = 96;
      const g = c.getContext('2d');
      g.drawImage(ov.oldImg, 1880, 150, 96, 96, 0, 0, 96, 96);
      return c.toDataURL('image/png').slice(-64);
    });
    check('O6d 竖屏缩放后画布原生分辨率仍为 640x360', backing.w === 640 && backing.h === 360, JSON.stringify(backing));
    check('O6e 缩放/横竖变化后记录坐标未被改写', recJsonBefore === recJsonAfter, '');
    check('O6f 缩放/横竖变化后原图像素未被改写', srcHashBefore === srcHashAfter, '');
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.click('#opoint-frame-024');
    await page.waitForFunction(() => window.overlayState().mode === 'dual' && !document.getElementById('save').disabled, null, { timeout: 10000 });
    check('O6g 切回新旧齐备时点后叠看控件恢复', true, '');
    await ctx.close();

    // ================= 独立页 /overlay/ =================
    {
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await ctx2.addInitScript(INIT_SRC);
      const page2 = await ctx2.newPage();
      const cdp2 = await ctx2.newCDPSession(page2);
      await cdp2.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
      await page2.goto(BASE + '/overlay/', { waitUntil: 'domcontentloaded' });
      await page2.waitForFunction(() => window.overlayState && window.overlayState().ready === true, null, { timeout: 60000 });
      const s0 = await page2.evaluate(() => window.overlayState());
      check('O7a 独立 /overlay/ 页就绪且像素预算达标', s0.pixels <= ORIGINAL_BUDGET, `${s0.pixels}/${s0.budget}`);
      const g1b = await cadenceSweep(page2, '#ratio', 0, 100, 2, 16);
      metrics['独立页_比例_等节奏'] = g1b.stats;
      check('O7b 独立页手势一 p95 ≤ 55ms', g1b.stats.p95 <= INTERVAL_P95_LIMIT_MS, `p95=${g1b.stats.p95?.toFixed(1)}ms n=${g1b.stats.samples}`);
      await setSlider(page2, '#ratio', 50);
      const g2b = await cadenceSweep(page2, '#position', 0, 1600, 16, 16);
      metrics['独立页_窗口_等节奏'] = g2b.stats;
      check('O7c 独立页手势二 p95 ≤ 55ms 且到达另一端', g2b.stats.p95 <= INTERVAL_P95_LIMIT_MS && g2b.endValue === 1600, `p95=${g2b.stats.p95?.toFixed(1)}ms end=${g2b.endValue}`);
      await page2.click('#save');
      await page2.waitForFunction(() => document.getElementById('evidence').textContent.includes('old'));
      const ev2 = JSON.parse(await page2.evaluate(() => document.getElementById('evidence').textContent));
      const st2 = await page2.evaluate(() => window.overlayState());
      check('O7d 独立页记点契约正确（old=[p+320,180]，new 含 D 偏移）', ev2.old[0] === st2.position + 320 && ev2.new[0] === st2.position + 320 + D, JSON.stringify(ev2));
      await ctx2.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\n================ 叠看验收指标（4x CPU 降速 Chromium） ================');
  for (const [k, v] of Object.entries(metrics)) {
    if (v && typeof v === 'object' && 'p95' in v) {
      console.log(`  ${k}: n=${v.samples} p50=${v.p50?.toFixed(1)}ms p95=${v.p95?.toFixed(1)}ms max=${v.max?.toFixed(1)}ms`);
    } else {
      console.log(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
    }
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length > 0) {
    console.log('失败项：');
    for (const f of failed) console.log(`  - ${f.name} ${f.detail}`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
