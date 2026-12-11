// 同机位两次安装叠看引擎（与框架无关，React 面板与 /overlay/ 独立页共用同一套坐标约定）。
//
// 样本坐标模型（由随包数据实测并与 calibration.json 对齐）：
// - old.png 2240x360、new.png 2264x360，各是一条含 FRAME 008/012/017/024
//   四个相同时点的横向条带，每格 560x360；
// - calibration.json 给出每版画面内两处固定红色地标的原生 x：
//   old [360,1730]、new [384,1754]，即新安装相对旧安装整体右移 D=24px，
//   且 new.png 左侧恰好有 24px 黑边（new[:,24:] 与 old 逐像素相同）；
// - 观察窗口原生尺寸 640x360，位置 p ∈ [0,1600] 是旧版图上的窗口左缘：
//   旧版取样矩形 (p,0,640,360)；按地标对齐后新版取样矩形 (p+D,0,640,360)，
//   于是同一物理点在两版原图中的坐标差恒为 D，且 p=1600 时两矩形恰好取到
//   各自条带末端（2240 与 2264），黑边被排除在叠看之外。
//
// 性能/内存约束（题目验收）：
// - 每次输入只做两次 1:1 drawImage 到唯一的 640x360 可见画布，不创建任何
//   全尺寸离屏画布/工作副本；额外保留的原生像素只有这块画布（230_400），
//   远小于一张完整原图（max(2240*360,2264*360)=815_040）；
// - 绘制在输入事件内同步完成，松手前最后一次输入即最终画面，不做防抖/异步
//   重绘，保证停手后立刻可见；paintTimes 记录每次真实合成的页面时钟时间，
//   供验收核算相邻更新间隔 p95。

export const VIEW_W = 640;
export const VIEW_H = 360;
export const POS_MIN = 0;
export const POS_MAX = 1600;
export const CENTER_X = VIEW_W / 2;
export const CENTER_Y = VIEW_H / 2;

const PAINT_LOG_CAP = 4096;
const RECORDS_KEY = 'finish-overlay-records-v1';

export interface OverlayCalibration {
  old: number[];
  new: number[];
}

export interface OverlayVersionMeta {
  file: string;
  width: number;
  height: number;
  label: string;
}

export interface OverlayPoint {
  id: string;
  frame: number;
  label: string;
  kind: 'dual' | 'single';
  cell?: number;
  position?: number;
  singleVersion?: 'old' | 'new';
  file?: string;
  width?: number;
  height?: number;
}

export interface OverlayManifest {
  title?: string;
  view?: { width: number; height: number; positionMin: number; positionMax: number; centerX: number; centerY: number };
  calibration: string;
  versions: Record<'old' | 'new', OverlayVersionMeta>;
  points: OverlayPoint[];
}

/** 写入两版各自原图的“同一点”坐标（原生像素，与预览缩放/屏幕朝向无关）。 */
export interface OverlaySamePoint {
  old: [number, number];
  new: [number, number];
}

export interface OverlayRecord {
  id: string;
  createdAt: string;
  pointId: string;
  frame: number;
  pointLabel: string;
  /** 保存时观察窗口左缘（旧版坐标）与新图可见比例 */
  position: number;
  ratio: number;
  /** 实际使用的地标对齐偏移 D（未对齐时为 0） */
  shift: number;
  aligned: boolean;
  same: OverlaySamePoint;
  sourceFiles: { old: string; new: string };
}

export interface OverlayState {
  ready: boolean;
  mode: 'dual' | 'single';
  pointId: string;
  position: number;
  ratio: number;
  shift: number;
  aligned: boolean;
  paintCount: number;
  lastPaintAt: number;
  /** 叠看为额外工作表面保留的画布/图像原生像素峰值（不含两版原图本身） */
  pixels: number;
  /** 两版原图 + 单图样本的原生像素合计（源记录，不是额外副本） */
  sourcePixels: number;
  /** 预算上限：一张完整原图的原生像素数 */
  budget: number;
  recordCount: number;
  paintTimes: number[];
}

export interface OverlayElements {
  canvas: HTMLCanvasElement;
  position: HTMLInputElement;
  ratio: HTMLInputElement;
  save: HTMLButtonElement;
  evidence: HTMLElement;
  positionValue?: HTMLElement | null;
  ratioValue?: HTMLElement | null;
  status?: HTMLElement | null;
  alignToggle?: HTMLInputElement | null;
}

type RecordsListener = (records: OverlayRecord[]) => void;
type PointListener = (pointId: string, mode: 'dual' | 'single') => void;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  return img.decode().then(() => img);
}

/** 从两处对应地标计算整体平移量 D = mean(newLandmark - oldLandmark)。 */
export function landmarkShift(cal: OverlayCalibration): number {
  const n = Math.min(cal.old.length, cal.new.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += cal.new[i] - cal.old[i];
  return Math.round(sum / n);
}

export class OverlayEngine {
  readonly el: OverlayElements;
  readonly baseUrl: string;
  manifest: OverlayManifest | null = null;
  calibration: OverlayCalibration | null = null;
  oldImg: HTMLImageElement | null = null;
  newImg: HTMLImageElement | null = null;
  singleImg: HTMLImageElement | null = null;
  singleFile: string | null = null;

  p = POS_MIN;
  ratio = 0.5;
  aligned = true;
  mode: 'dual' | 'single' = 'dual';
  pointId = '';

  ready = false;
  paintCount = 0;
  lastPaintAt = 0;
  paintTimes: number[] = [];
  private peakExtraPixels = 0;
  records: OverlayRecord[] = [];
  private recordSeq = 0;
  private ctx: CanvasRenderingContext2D;
  private destroyed = false;
  private drag: { pointerId: number; startX: number; startP: number; scale: number } | null = null;

  onRecordsChange: RecordsListener | null = null;
  onPointChange: PointListener | null = null;

  private readonly handlers: Array<{ target: EventTarget; type: string; fn: EventListener }> = [];

  constructor(elements: OverlayElements, baseUrl = './overlay/') {
    this.el = elements;
    this.baseUrl = baseUrl;
    const ctx = elements.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('无法获取叠看画布 2d 上下文');
    this.ctx = ctx;
    elements.canvas.width = VIEW_W;
    elements.canvas.height = VIEW_H;
    elements.position.min = String(POS_MIN);
    elements.position.max = String(POS_MAX);
    elements.position.value = String(POS_MIN);
    elements.ratio.min = '0';
    elements.ratio.max = '100';
    elements.ratio.value = '50';
    this.peakExtraPixels = VIEW_W * VIEW_H;
    this.bind();
    this.installGlobalHooks();
  }

  // ---------- 生命周期 ----------

  async init(initialRecords: OverlayRecord[] = []): Promise<void> {
    this.records = [...initialRecords];
    const [manifest, calibration] = await Promise.all([
      fetch(this.baseUrl + 'timeline.json').then(r => {
        if (!r.ok) throw new Error(`timeline.json 加载失败：HTTP ${r.status}`);
        return r.json() as Promise<OverlayManifest>;
      }),
      fetch(this.baseUrl + 'calibration.json').then(r => {
        if (!r.ok) throw new Error(`calibration.json 加载失败：HTTP ${r.status}`);
        return r.json() as Promise<OverlayCalibration>;
      }),
    ]);
    if (this.destroyed) return;
    this.manifest = manifest;
    this.calibration = calibration;
    const view = manifest.view;
    if (view) {
      // 清单若给出不同视口，以清单为准（本样本固定 640x360 / 0..1600）。
      if (view.width !== VIEW_W || view.height !== VIEW_H) {
        this.el.canvas.width = view.width;
        this.el.canvas.height = view.height;
      }
      this.el.position.min = String(view.positionMin ?? POS_MIN);
      this.el.position.max = String(view.positionMax ?? POS_MAX);
    }
    const [oldImg, newImg] = await Promise.all([
      loadImage(this.baseUrl + manifest.versions.old.file),
      loadImage(this.baseUrl + manifest.versions.new.file),
    ]);
    if (this.destroyed) return;
    this.oldImg = oldImg;
    this.newImg = newImg;
    const firstDual = manifest.points.find(pt => pt.kind === 'dual') ?? manifest.points[0];
    this.selectPoint(firstDual.id, true);
    this.ready = true;
    this.paint();
    this.emitState();
  }

  destroy(): void {
    this.destroyed = true;
    for (const { target, type, fn } of this.handlers) target.removeEventListener(type, fn);
    this.handlers.length = 0;
    const w = window as unknown as { __overlay?: OverlayEngine };
    if (w.__overlay === this) delete w.__overlay;
  }

  hydrateRecords(records: OverlayRecord[]): void {
    this.records = [...records];
  }

  // ---------- 事件绑定 ----------

  private on(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn);
    this.handlers.push({ target, type, fn });
  }

  private bind(): void {
    this.on(this.el.position, 'input', () => this.setPosition(Number(this.el.position.value)));
    this.on(this.el.position, 'change', () => this.commit());
    this.on(this.el.ratio, 'input', () => this.setRatio(Number(this.el.ratio.value) / 100));
    this.on(this.el.ratio, 'change', () => this.commit());
    this.on(this.el.save, 'click', () => this.savePoint());
    if (this.el.alignToggle) {
      this.on(this.el.alignToggle, 'change', () => {
        this.aligned = this.el.alignToggle!.checked;
        this.paint();
        this.emitState();
      });
    }
    // 直接在叠看画面上横向拖动 = 移动观察窗口（与滑杆双向同步）。
    const canvas = this.el.canvas;
    this.on(canvas, 'pointerdown', (ev) => {
      if (this.mode !== 'dual') return;
      const e = ev as PointerEvent;
      const rect = canvas.getBoundingClientRect();
      this.drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startP: this.p,
        scale: VIEW_W / Math.max(1, rect.width),
      };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    });
    this.on(canvas, 'pointermove', (ev) => {
      if (!this.drag) return;
      const e = ev as PointerEvent;
      if (e.pointerId !== this.drag.pointerId) return;
      const dxNative = (e.clientX - this.drag.startX) * this.drag.scale;
      this.setPosition(clamp(Math.round(this.drag.startP + dxNative), this.posMin, this.posMax));
    });
    const endDrag = (ev: Event) => {
      if (!this.drag) return;
      const e = ev as PointerEvent;
      if (e.pointerId === this.drag.pointerId) {
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch {
          /* 指针可能已释放 */
        }
      }
      this.drag = null;
      canvas.style.cursor = 'grab';
      this.commit();
    };
    this.on(canvas, 'pointerup', endDrag);
    this.on(canvas, 'pointercancel', endDrag);
  }

  private commit(): void {
    // 滑杆/拖动松手（change / pointerup）：确保最终值立刻合成一帧并留下提交时间。
    this.paint();
    this.emitState();
  }

  // ---------- 状态操作 ----------

  get shift(): number {
    return this.calibration ? landmarkShift(this.calibration) : 0;
  }

  get posMin(): number {
    return Number(this.el.position.min || POS_MIN);
  }

  get posMax(): number {
    return Number(this.el.position.max || POS_MAX);
  }

  setPosition(p: number): void {
    const next = clamp(Math.round(p), this.posMin, this.posMax);
    if (next === this.p && this.el.position.value === String(next)) {
      // 即使值未变也允许外部触发一次绘制（通常不会走到）。
    }
    this.p = next;
    if (this.el.position.value !== String(next)) this.el.position.value = String(next);
    if (this.el.positionValue) this.el.positionValue.textContent = String(next);
    this.paint();
  }

  setRatio(r: number): void {
    this.ratio = clamp(r, 0, 1);
    const v = Math.round(this.ratio * 100);
    if (this.el.ratio.value !== String(v)) this.el.ratio.value = String(v);
    if (this.el.ratioValue) this.el.ratioValue.textContent = `${v}%`;
    this.paint();
  }

  selectPoint(id: string, initial = false): void {
    const pt = this.manifest?.points.find(x => x.id === id);
    if (!pt) return;
    this.pointId = id;
    if (pt.kind === 'single') {
      this.mode = 'single';
      this.el.position.disabled = true;
      this.el.ratio.disabled = true;
      this.el.save.disabled = true;
      if (this.el.alignToggle) this.el.alignToggle.disabled = true;
      if (this.el.status) {
        this.el.status.textContent = `「${pt.label}」缺少旧安装画面：仅保留单图查看，不能生成新旧叠看证据。`;
        this.el.status.className = 'overlay-status warn';
      }
      void this.ensureSingleImage(pt).then(() => {
        if (!this.destroyed) this.paint();
      });
    } else {
      this.mode = 'dual';
      this.singleImg = null;
      this.singleFile = null;
      this.el.position.disabled = false;
      this.el.ratio.disabled = false;
      this.el.save.disabled = false;
      if (this.el.alignToggle) this.el.alignToggle.disabled = false;
      const p = pt.position ?? POS_MIN;
      this.p = clamp(p, this.posMin, this.posMax);
      this.el.position.value = String(this.p);
      if (this.el.positionValue) this.el.positionValue.textContent = String(this.p);
      this.setRatio(this.ratio); // 同步比例显示并重绘
      if (this.el.status) {
        const d = this.aligned ? this.shift : 0;
        this.el.status.textContent =
          `「${pt.label}」新旧两版齐备；已按两处固定地标对齐（新图相对旧图平移 ${d}px，黑边已排除）。`;
        this.el.status.className = 'overlay-status ok';
      }
      if (!initial) this.paint();
    }
    this.onPointChange?.(id, this.mode);
    this.emitState();
  }

  private async ensureSingleImage(pt: OverlayPoint): Promise<void> {
    const file = pt.file ?? '';
    if (this.singleFile === file && this.singleImg) return;
    this.singleFile = file;
    this.singleImg = await loadImage(this.baseUrl + file);
  }

  restoreRecord(rec: OverlayRecord): void {
    if (!this.manifest?.points.some(p => p.id === rec.pointId && p.kind === 'dual')) return;
    if (this.el.alignToggle) this.el.alignToggle.checked = rec.aligned;
    this.aligned = rec.aligned;
    this.selectPoint(rec.pointId);
    this.setRatio(rec.ratio);
    this.setPosition(rec.position);
    this.paint();
    this.emitState();
  }

  // ---------- 渲染 ----------

  /** 同步合成一帧：两次 1:1 drawImage + 中心核对点标记；记录真实更新时间。 */
  paint(): void {
    if (this.destroyed) return;
    const ctx = this.ctx;
    const cw = this.el.canvas.width;
    const ch = this.el.canvas.height;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, cw, ch);

    if (this.mode === 'single') {
      const img = this.singleImg;
      if (img) {
        // 单图按原生像素 1:1 居中（不拉伸、不生成叠看），两侧留黑。
        const x = Math.round((cw - img.naturalWidth) / 2);
        const y = Math.round((ch - img.naturalHeight) / 2);
        ctx.drawImage(img, x, y);
      } else {
        ctx.fillStyle = '#9fb4cc';
        ctx.font = '20px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('单图加载中…', cw / 2, ch / 2);
        ctx.textAlign = 'start';
      }
    } else if (this.oldImg && this.newImg) {
      const D = this.aligned ? this.shift : 0;
      const vw = VIEW_W;
      const vh = VIEW_H;
      // 旧版打底（不透明）；新版按可见比例叠加上去。两取样矩形均为 640x360 原生 1:1。
      ctx.drawImage(this.oldImg, this.p, 0, vw, vh, 0, 0, vw, vh);
      ctx.globalAlpha = this.ratio;
      ctx.drawImage(this.newImg, this.p + D, 0, vw, vh, 0, 0, vw, vh);
      ctx.globalAlpha = 1;
      this.drawCenterReticle(ctx);
    }

    this.paintCount += 1;
    const now = performance.now();
    this.lastPaintAt = now;
    this.paintTimes.push(now);
    if (this.paintTimes.length > PAINT_LOG_CAP) this.paintTimes.splice(0, this.paintTimes.length - PAINT_LOG_CAP);
    this.peakExtraPixels = Math.max(this.peakExtraPixels, cw * ch);
  }

  /** 观察窗口中心的“同一点”标记（青色十字，不形成贯穿列，不干扰线/地标读取）。 */
  private drawCenterReticle(ctx: CanvasRenderingContext2D): void {
    const x = CENTER_X;
    const y = CENTER_Y;
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.beginPath();
    ctx.moveTo(x - 16, y);
    ctx.lineTo(x - 5, y);
    ctx.moveTo(x + 5, y);
    ctx.lineTo(x + 16, y);
    ctx.moveTo(x, y - 16);
    ctx.lineTo(x, y - 5);
    ctx.moveTo(x, y + 5);
    ctx.lineTo(x, y + 16);
    ctx.stroke();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#28e7ff';
    ctx.stroke();
    ctx.restore();
  }

  // ---------- 记点：把窗口中心这个同一点分别写入两版原图像素坐标 ----------

  savePoint(): OverlayRecord | null {
    if (this.mode !== 'dual' || !this.manifest) return null;
    const pt = this.manifest.points.find(x => x.id === this.pointId);
    if (!pt) return null;
    const D = this.aligned ? this.shift : 0;
    const oldXY: [number, number] = [this.p + CENTER_X, CENTER_Y];
    const newXY: [number, number] = [this.p + D + CENTER_X, CENTER_Y];
    const rec: OverlayRecord = {
      id: `ov-${Date.now()}-${++this.recordSeq}`,
      createdAt: new Date().toISOString(),
      pointId: pt.id,
      frame: pt.frame,
      pointLabel: pt.label,
      position: this.p,
      ratio: this.ratio,
      shift: D,
      aligned: this.aligned,
      same: { old: oldXY, new: newXY },
      sourceFiles: { old: this.manifest.versions.old.file, new: this.manifest.versions.new.file },
    };
    this.records = [rec, ...this.records];
    // 与复现原型相同的证据输出形状（两版各自原图坐标），并保留完整记录供回溯。
    this.el.evidence.textContent = JSON.stringify({ old: rec.same.old, new: rec.same.new });
    this.onRecordsChange?.(this.records);
    this.emitState();
    return rec;
  }

  // ---------- 验收钩子 ----------

  state(): OverlayState {
    const sourcePixels =
      (this.oldImg ? this.oldImg.naturalWidth * this.oldImg.naturalHeight : 0) +
      (this.newImg ? this.newImg.naturalWidth * this.newImg.naturalHeight : 0) +
      (this.singleImg ? this.singleImg.naturalWidth * this.singleImg.naturalHeight : 0);
    const budget = this.manifest
      ? Math.max(
          this.manifest.versions.old.width * this.manifest.versions.old.height,
          this.manifest.versions.new.width * this.manifest.versions.new.height,
        )
      : VIEW_W * VIEW_H;
    return {
      ready: this.ready,
      mode: this.mode,
      pointId: this.pointId,
      position: this.p,
      ratio: this.ratio,
      shift: this.shift,
      aligned: this.aligned,
      paintCount: this.paintCount,
      lastPaintAt: this.lastPaintAt,
      pixels: this.peakExtraPixels,
      sourcePixels,
      budget,
      recordCount: this.records.length,
      paintTimes: [...this.paintTimes],
    };
  }

  /** 更细的光栅审计：列出叠看根节点内全部画布/图像的原生像素。 */
  rasterAudit(root: HTMLElement): { canvases: Array<{ id: string; width: number; height: number; pixels: number }>; images: Array<{ src: string; naturalWidth: number; naturalHeight: number; pixels: number }>; totalExtraPixels: number; budget: number } {
    const canvases = [...root.querySelectorAll('canvas')].map(c => ({
      id: c.id || '(no-id)',
      width: c.width,
      height: c.height,
      pixels: c.width * c.height,
    }));
    const images = [...root.querySelectorAll('img')].map(i => ({
      src: i.getAttribute('src') ?? '',
      naturalWidth: i.naturalWidth,
      naturalHeight: i.naturalHeight,
      pixels: i.naturalWidth * i.naturalHeight,
    }));
    return {
      canvases,
      images,
      totalExtraPixels: canvases.reduce((s, c) => s + c.pixels, 0),
      budget: this.state().budget,
    };
  }

  private emitState(): void {
    const w = window as unknown as { overlayState?: () => OverlayState };
    if (w.overlayState) w.overlayState = () => this.state();
  }

  private installGlobalHooks(): void {
    const w = window as unknown as {
      overlayState?: () => OverlayState;
      overlayRecords?: () => OverlayRecord[];
      __overlay?: OverlayEngine;
    };
    w.overlayState = () => this.state();
    w.overlayRecords = () => [...this.records];
    w.__overlay = this;
  }
}

export { RECORDS_KEY };
