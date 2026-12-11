import { useEffect, useRef, useState } from 'react';
import {
  OverlayEngine,
  RECORDS_KEY,
  type OverlayManifest,
  type OverlayRecord,
} from './engine';

function loadStoredRecords(): OverlayRecord[] {
  try {
    const raw = localStorage.getItem(RECORDS_KEY);
    const parsed = raw ? (JSON.parse(raw) as OverlayRecord[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/** 从一条叠看记录回到两版原图的来源位置：原图上按原生坐标放同点标记。 */
function SourceInspector({ record, onClose }: { record: OverlayRecord; onClose: () => void }) {
  const sources = [
    {
      key: 'old' as const,
      title: `旧安装原图 old.png`,
      file: record.sourceFiles.old,
      point: record.same.old,
      natural: { w: 2240, h: 360 },
      tone: 'old',
    },
    {
      key: 'new' as const,
      title: `新安装原图 new.png`,
      file: record.sourceFiles.new,
      point: record.same.new,
      natural: { w: 2264, h: 360 },
      tone: 'new',
    },
  ];
  return (
    <section id="source-inspector" aria-label="记录回溯：两版来源位置">
      <h3>
        从核对记录回到两个来源位置
        <small>
          （比赛帧 {record.frame} · 窗口 p={record.position} · 比例{' '}
          {Math.round(record.ratio * 100)}% · 地标对齐偏移 {record.shift}px）
        </small>
      </h3>
      <div className="source-grid">
        {sources.map(s => (
          <figure key={s.key} className={`source-figure ${s.tone}`}>
            <div className="source-img-wrap">
              <img
                src={`./overlay/${s.file}`}
                alt={`${s.title}，记录同点坐标 (${s.point[0]}, ${s.point[1]})`}
                width={s.natural.w}
                height={s.natural.h}
              />
              <span
                className="src-marker"
                style={{
                  left: `${(s.point[0] / s.natural.w) * 100}%`,
                  top: `${(s.point[1] / s.natural.h) * 100}%`,
                }}
                aria-label={`来源同点 ${s.point[0]},${s.point[1]}`}
              >
                <span className="src-marker-dot" />
              </span>
            </div>
            <figcaption>
              <strong>{s.title}</strong>
              <br />
              同点原生坐标：<code>[{s.point[0]}, {s.point[1]}]</code>
              {s.key === 'new' && record.aligned && (
                <>
                  {' '}
                  ＝ 旧版坐标 + 地标偏移 {record.shift}（同一物理点）
                </>
              )}
            </figcaption>
          </figure>
        ))}
      </div>
      <p className="source-note">
        标记坐标保存在各版原图的原生像素坐标系中；预览窗口缩放、横竖屏变化只改变显示尺寸，
        不会改写任一版原图或记录坐标。
      </p>
      <button type="button" onClick={onClose}>
        关闭来源位置
      </button>
    </section>
  );
}

export function OverlayPanel() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const positionRef = useRef<HTMLInputElement | null>(null);
  const ratioRef = useRef<HTMLInputElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  const evidenceRef = useRef<HTMLOutputElement | null>(null);
  const positionValueRef = useRef<HTMLSpanElement | null>(null);
  const ratioValueRef = useRef<HTMLSpanElement | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);
  const alignRef = useRef<HTMLInputElement | null>(null);
  const engineRef = useRef<OverlayEngine | null>(null);

  const [manifest, setManifest] = useState<OverlayManifest | null>(null);
  const [ready, setReady] = useState(false);
  const [activeId, setActiveId] = useState('');
  const [mode, setMode] = useState<'dual' | 'single'>('dual');
  const [records, setRecords] = useState<OverlayRecord[]>(loadStoredRecords);
  const [openRecordId, setOpenRecordId] = useState<string | null>(null);

  useEffect(() => {
    const engine = new OverlayEngine(
      {
        canvas: canvasRef.current!,
        position: positionRef.current!,
        ratio: ratioRef.current!,
        save: saveRef.current!,
        evidence: evidenceRef.current!,
        positionValue: positionValueRef.current,
        ratioValue: ratioValueRef.current,
        status: statusRef.current,
        alignToggle: alignRef.current,
      },
      './overlay/',
    );
    engineRef.current = engine;
    engine.onRecordsChange = recs => {
      setRecords(recs);
      try {
        localStorage.setItem(RECORDS_KEY, JSON.stringify(recs));
      } catch {
        /* 存储不可用时仅保留页面状态 */
      }
    };
    engine.onPointChange = (id, m) => {
      setActiveId(id);
      setMode(m);
    };
    void engine.init(loadStoredRecords()).then(() => {
      setManifest(engine.manifest);
      setReady(true);
    });
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  const openRecord = records.find(r => r.id === openRecordId) ?? null;

  function clearRecords() {
    setRecords([]);
    engineRef.current?.hydrateRecords([]);
    try {
      localStorage.removeItem(RECORDS_KEY);
    } catch {
      /* ignore */
    }
    setOpenRecordId(null);
  }

  return (
    <section id="overlay-review" aria-label="同机位两次安装叠看">
      <h2>
        同机位两次安装叠看
        <small> 终点机位 · 摄像头碰歪前的旧安装 vs 事后补送的新安装（带黑边、判线移位）</small>
      </h2>
      <p className="overlay-intro">
        样本为每版画面内两处固定红色地标、实际白色判线，以及 FRAME 008/012/017/024
        一段新旧相同时点。拖动<b>观察窗口位置</b>平移画面、拖动<b>新图可见比例</b>做透明叠合；
        窗口中心即核对同一点，点击“将同一点写入两版”会把该点分别记到旧版与新版各自的原图像素坐标。
        缺少旧画面的时点只保留单图，不能生成叠看证据。
      </p>

      <div className="overlay-points" role="group" aria-label="叠看时点">
        {(manifest?.points ?? []).map(pt => (
          <button
            key={pt.id}
            type="button"
            id={`opoint-${pt.id}`}
            className={pt.id === activeId ? 'active' : ''}
            aria-pressed={pt.id === activeId}
            disabled={!ready}
            onClick={() => engineRef.current?.selectPoint(pt.id)}
          >
            {pt.label}
          </button>
        ))}
        {!manifest && <span className="overlay-loading">叠看样本加载中…</span>}
      </div>

      <div className="overlay-stage">
        <div className="overlay-canvas-box">
          <canvas
            id="merged"
            ref={canvasRef}
            width={640}
            height={360}
            aria-label="新旧两版画面叠合预览，可左右拖动移动观察窗口"
          />
          <p ref={statusRef} className="overlay-status" role="status">
            正在加载叠看样本…
          </p>
        </div>
        <div className="overlay-controls">
          <label className="overlay-control">
            <span className="overlay-control-label">
              观察窗口位置 <span ref={positionValueRef} className="overlay-value">0</span>
            </span>
            <input
              id="position"
              ref={positionRef}
              type="range"
              min={0}
              max={1600}
              defaultValue={0}
              aria-label="观察窗口位置（0 到 1600 原生像素）"
            />
            <span className="overlay-hint">也可直接在画面上左右拖动；范围 0–1600（原图原生像素）</span>
          </label>
          <label className="overlay-control">
            <span className="overlay-control-label">
              新图可见比例 <span ref={ratioValueRef} className="overlay-value">50%</span>
            </span>
            <input
              id="ratio"
              ref={ratioRef}
              type="range"
              min={0}
              max={100}
              defaultValue={50}
              aria-label="新图可见比例（0 到 100 百分比）"
            />
            <span className="overlay-hint">0% 只看旧版，100% 只看新版，中间为透明叠合</span>
          </label>
          <label className="overlay-align">
            <input ref={alignRef} type="checkbox" defaultChecked />
            按两处固定地标自动对齐（计算新图平移量并排除黑边）
          </label>
          <button id="save" ref={saveRef} type="button" disabled={!ready || mode === 'single'}>
            将同一点写入两版
          </button>
          <output id="evidence" ref={evidenceRef} aria-live="polite" />
          <p className="overlay-budget">
            叠看额外工作表面仅 #merged 画布 640×360＝230,400 原生像素；
            一张完整原图上限 815,040（new.png 2264×360）。
          </p>
        </div>
      </div>

      <section id="overlay-records" aria-label="叠看核对记录">
        <h3>
          叠看核对记录（{records.length}）
          {records.length > 0 && (
            <button type="button" className="overlay-clear" onClick={clearRecords}>
              清空记录
            </button>
          )}
        </h3>
        {records.length === 0 ? (
          <p className="overlay-empty">
            尚未写入同一点。在新旧齐备的时点调整窗口与比例后，点击“将同一点写入两版”。
          </p>
        ) : (
          <ul className="overlay-record-list">
            {records.map(r => (
              <li key={r.id} className="overlay-record" data-record-id={r.id}>
                <div className="overlay-record-head">
                  <strong>比赛帧 {r.frame}</strong>
                  <span>{r.pointLabel}</span>
                  <time>{formatTime(r.createdAt)}</time>
                </div>
                <div className="overlay-record-coords">
                  旧版原图像素 <code>[{r.same.old[0]}, {r.same.old[1]}]</code> · 新版原图像素{' '}
                  <code>[{r.same.new[0]}, {r.same.new[1]}]</code>
                  （对齐偏移 {r.shift}px）
                </div>
                <div className="overlay-record-actions">
                  <button type="button" onClick={() => setOpenRecordId(r.id)}>
                    从记录回到两个来源位置
                  </button>
                  <button type="button" onClick={() => engineRef.current?.restoreRecord(r)}>
                    回到叠看该点
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {openRecord && <SourceInspector record={openRecord} onClose={() => setOpenRecordId(null)} />}
      </section>
    </section>
  );
}
