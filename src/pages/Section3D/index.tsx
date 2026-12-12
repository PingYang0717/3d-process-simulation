// 簡化版的頁面（plan v17 §5.1）：頂端列、左欄結構、中間 3D＋三張唯讀切面（和原版同位置）、右欄動作面板＋「改了哪些」。
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Divider, Dropdown, InputNumber, Modal, Segmented, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { AimOutlined, DoubleLeftOutlined, DoubleRightOutlined, DownloadOutlined, ExpandOutlined, LeftOutlined, RedoOutlined, RightOutlined, UndoOutlined, UploadOutlined } from '@ant-design/icons';
import { type Axis, type Vec3, sameBBox } from './model';
import { type Editor, type Op, type SelectMode, useEditor } from './editor';
import { BusyBar } from './BusyBar';
import { type LiveValue, useLive, useLiveValue } from '../../ui/liveValue';
import { useSlice } from './drawSlice';
import type { SliceData } from '../../core/client';
import type { ViewMode, ViewPreset, View3DHandle } from './views';
import { SliceView, View3D, preloadViews } from './views.lazy';
import { SliceZoom } from './SliceZoom';
import { zoomMemory } from './sliceXf';
import { overlayOpen, typingIn, usePersisted } from '../../ui/persist';
import { useEvent } from '../../ui/useEvent';
import { useStable } from '../../ui/stable';
import { countRender } from '../../ui/memoEd';
import { Resizer } from '../../ui/Resizer';
import { StructureList } from './StructureList';
import { UploadPanel } from './UploadPanel';
import { ActionPanel } from './ActionPanel';
import { type CtxTarget, CtxMenu } from './CtxMenu';
import { ChangeList } from './ChangeList';
import { faceName, nmText } from './stepWords';

const { Text } = Typography;

/** 切面標題（和原版相同）。 */
export const AXIS_NAME: Record<Axis, string> = { z: 'XY 正面', y: 'XZ 上視', x: 'YZ 側面' };

/** 一張切面的資料：位置、版本、選取、拖拉預覽改變就跟擁有者要。 */
function SliceFeed({ ed, axis, at, book, pv, children }: { ed: Editor; axis: Axis; at: number; book: 'base' | 'cur'; pv: LiveValue<PvLive>; children: (d: SliceData | null) => ReactNode }) {
  const p = useLive(pv);
  const data = useSlice(ed.client, { axis, at, book, version: ed.version, sel: ed.sel, preview: p.active && book === 'cur', tick: p.active ? p.tick : 0, ready: ed.ready });
  return <>{children(data)}</>;
}
function WithLive<T>({ live, children }: { live: LiveValue<T>; children: (v: T) => ReactNode }) {
  return <>{children(useLive(live))}</>;
}
/** 欄寬：拖拉中走 live value，停下來 300 ms 後才寫回 localStorage。 */
function useLiveWidth(key: string, init: number): LiveValue<number> {
  const [w, setW] = usePersisted(key, init);
  const live = useLiveValue(w);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = live.subscribe(() => {
      if (t) clearTimeout(t);
      t = setTimeout(() => setW(live.get()), 300);
    });
    return () => {
      off();
      if (t) {
        clearTimeout(t);
        setW(live.get());
      }
    };
  }, [live, setW]);
  return live;
}
function TooBigNote({ live }: { live: LiveValue<boolean> }) {
  const on = useLive(live);
  return on ? (
    <div className="too-big-note" role="status">
      範圍太大，放開後才會在 3D 看到結果
    </div>
  ) : null;
}
function HoverText({ live, idle }: { live: LiveValue<string | null>; idle: string }) {
  const h = useLive(live);
  return <>{h || idle}</>;
}

const voxelCount = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : `${(n / 1e3).toFixed(0)} K`);

/** 拖拉預覽的狀態（plan v24 §3.6）：擁有者的預覽工作階段；tick 每回一次 +1（切面跟著重要）。 */
interface PvLive {
  active: boolean;
  tick: number;
}

/**
 * 拖拉預覽（plan v24 §3.6）：按下箭頭開一個工作階段，拖到第 n 格送 to(n)（同時最多一個在飛，永遠送最新的）；
 * 平移換了方向、換了結構就重開。放開：把最後的 n 送出去，再「套用預覽」（不重算）。
 */
function usePreviewDrag(ed: Editor, tooBig: LiveValue<boolean>, live: LiveValue<PvLive>) {
  const st = useRef({ sig: '', inflight: false, pending: null as number | null, sent: null as number | null });
  const sigOf = (op: Op) => (op.kind === 'material' ? '' : `${op.kind}|${op.keys.join(',')}|${op.dir.join()}`);
  const nOf = (op: Op) => (op.kind === 'material' ? 0 : op.n);
  const send = (n: number) => {
    const S = st.current;
    S.inflight = true;
    S.sent = n;
    ed.client.preview.to(n).then(
      (r) => {
        if (st.current.sig) {
          tooBig.set(!r.meshed);
          live.set({ active: true, tick: live.get().tick + 1 });
        }
      },
      () => {},
    ).finally(() => {
      S.inflight = false;
      if (S.sig && S.pending !== null && S.pending !== S.sent) {
        const p = S.pending;
        S.pending = null;
        send(p);
      }
    });
  };
  const stop = () => {
    const S = st.current;
    if (!S.sig) return;
    S.sig = '';
    S.pending = null;
    S.sent = null;
    tooBig.set(false);
    live.set({ active: false, tick: live.get().tick + 1 });
  };
  /** 拖拉中：op＝null 收掉。 */
  const move = (op: Op | null) => {
    const S = st.current;
    if (!op || op.kind === 'material') {
      if (S.sig) ed.client.preview.cancel();
      stop();
      return;
    }
    const sig = sigOf(op);
    if (sig !== S.sig) {
      // 新的工作階段（擁有者依序處理：start 一定在之後的 to 前面）
      S.sig = sig;
      S.sent = null;
      S.pending = null;
      void ed.client.preview.start({ keys: op.keys, kind: op.kind, dir: op.dir }).catch(() => {});
      live.set({ active: true, tick: live.get().tick });
    }
    const n = nOf(op);
    if (S.inflight) S.pending = n;
    else if (n !== S.sent) send(n);
  };
  /** 放開：同一個工作階段就提交它；要先問（會整個消失）或沒有工作階段就照一般的方式。 */
  const release = (op: Op) => {
    const S = st.current;
    const same = S.sig && S.sig === sigOf(op);
    if (!same || ed.needsAsk(op)) {
      if (S.sig) ed.client.preview.cancel();
      stop();
      ed.commitAsk(op);
      return;
    }
    const n = nOf(op);
    if (S.sent !== n || S.inflight) {
      S.pending = null;
      S.sent = n;
      void ed.client.preview.to(n).catch(() => {});
    }
    stop();
    void ed.commitPreview(op);
  };
  return { move, release };
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#fff" strokeWidth="1.6">
          <path d="M2 13h12M4 13V8a4 4 0 0 1 8 0v5" />
        </svg>
      </span>
      <h1 className="brand-name">Section Editor</h1>
      <Tag bordered={false}>3D</Tag>
    </div>
  );
}

export default function Section3DPage() {
  const ed = useEditor();
  useLayoutEffect(() => countRender('Section3DPage'));
  const leftW = useLiveWidth('leftW', 240);
  const rightW = useLiveWidth('rightW', 350);
  const hover = useLiveValue<string | null>(null);
  // 左右兩欄與 2D 切面可以收合（plan v19 §3.3、§3.5）；切面預設收起。記在 localStorage。
  const [leftOpen, setLeftOpen] = usePersisted('leftOpen', true);
  const [rightOpen, setRightOpen] = usePersisted('rightOpen', true);
  const [slicesOpen, setSlicesOpen] = usePersisted('slicesOpen', false);
  const [uploadOpen, setUploadOpen] = useState(false);
  // ---- 開啟就是主畫面（plan v18 §3.1）：自動載入簡單範例；3D 引擎同時抓 ----
  const [bootErr, setBootErr] = useState<string | null>(null);
  const boot = useEvent(() => {
    setBootErr(null);
    ed.demo('basic').catch((e: unknown) => setBootErr((e as Error)?.message ?? String(e)));
  });
  const booted = useRef(false);
  useEffect(() => {
    // StrictMode 的 effect 會跑兩次：範例只產生一次
    if (booted.current) return;
    booted.current = true;
    preloadViews();
    boot();
  }, [boot]);
  /** 改後／改前（plan v17 §5.8：看改動只留這個切換＋「改了哪些」）。 */
  const mode: ViewMode = ed.mode;
  const setMode = ed.setMode;
  const peek = mode === 'orig';
  /** 放大成主畫面的那一張切面（plan v18 §3.2）；null＝主畫面是 3D。每次載入新檔案都回到 3D，縮放的記憶也清掉。 */
  const [big, setBig] = useState<Axis | null>(null);
  useEffect(() => {
    setBig(null);
    zoomMemory.clear();
  }, [ed.meta]);
  const view = useRef<View3DHandle | null>(null);
  const tagRef = useRef<HTMLDivElement>(null);

  // ---- 拖拉預覽：擁有者的工作階段（plan v24 §3.6） ----
  const tooBig = useLiveValue(false);
  const pvLive = useLiveValue<PvLive>({ active: false, tick: 0 });
  const drag = usePreviewDrag(ed, tooBig, pvLive);
  useEffect(() => {
    // 換模型、切「改前」：預覽收掉
    drag.move(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.meta, mode]);

  // ---- 剛做完一步：改到的外框閃一下 ----
  useEffect(() => {
    if (!ed.last?.box || mode !== 'now') return;
    view.current?.flash();
    view.current?.stepBox(ed.last.box);
  }, [ed.last]);
  // 沒有改動時「改前」沒有意義
  useEffect(() => {
    if (mode === 'orig' && !ed.diffCount) setMode('now');
  }, [mode, ed.diffCount]);
  // 有改動時，關閉或重新整理前先問一下
  const dirty = ed.diffCount > 0;
  useEffect(() => {
    if (!dirty) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [dirty]);

  // ---- 鍵盤：F 對準選取、H 全貌（其他鍵在 editor） ----
  const keyDown = (e: KeyboardEvent) => {
    if (typingIn(e.target) || overlayOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'f' && ed.sel.size) view.current?.setView('fit');
    else if (k === 'h') view.current?.setView('home');
    // Esc：有選取時先取消選取（editor）；沒有選取才把放大的切面還原
    else if (e.key === 'Escape' && big && !ed.sel.size) setBig(null);
  };
  const keyRef = useRef(keyDown);
  keyRef.current = keyDown;
  useEffect(() => {
    const down = (e: KeyboardEvent) => keyRef.current(e);
    document.addEventListener('keydown', down);
    return () => document.removeEventListener('keydown', down);
  }, []);

  // 選取的結構改變時：箭頭的外框（最後選的那一個）
  const handleBox = useStable(ed.handleComp?.bbox ?? null, sameBBox);
  // 箭頭貼在結構實際的表面上（擁有者算的，editor 跟它要）
  const handlePos = ed.handles;
  const selBBox = useStable(ed.selBox, sameBBox);
  const book = peek ? 'base' : 'cur';
  const cursorAt = (a: Axis) => (a === 'x' ? ed.cursor[0] : a === 'y' ? ed.cursor[1] : ed.cursor[2]);
  const axisMax = (a: Axis) => (a === 'x' ? ed.vol.X : a === 'y' ? ed.vol.Y : ed.vol.Z) - 1;
  const setCursorAxis = (a: Axis, v: number) => {
    const next: Vec3 = [...ed.cursor];
    next[a === 'x' ? 0 : a === 'y' ? 1 : 2] = Math.max(0, Math.min(axisMax(a), Math.round(v)));
    ed.setCursor(next);
  };
  const pickInSlice = useEvent((p: [number, number, number], m: SelectMode) => {
    ed.setCursor(p);
    if (peek) return;
    void ed.client.structAt(p).then((key) => ed.pickKey(key, p, m));
  });
  // 右鍵選單（換材質）：在多選的其中一個上按＝整批一起；不改變選取
  const [ctx, setCtx] = useState<CtxTarget | null>(null);
  const openCtx = useEvent((keys: string[], x: number, y: number) => {
    if (peek || ed.busy) return;
    const ks = keys.length === 1 && ed.sel.size > 1 && ed.sel.has(keys[0]) ? [...ed.sel] : keys;
    setCtx({ keys: ks, x, y });
  });
  const closeCtx = useEvent(() => setCtx(null));
  const ctxAtKey = useEvent((key: string, x: number, y: number) => {
    const c = ed.compByKey.get(key);
    if (c && c.mat !== 0) openCtx([c.key], x, y);
  });
  const ctxInSlice = useEvent((p: [number, number, number], x: number, y: number) => void ed.client.structAt(p).then((k) => k && ctxAtKey(k, x, y)));
  const stepAxis = useEvent((a: Axis, d: number) => ed.stepCursor(a, d));
  const stepFns = useMemo<Record<Axis, (d: number) => void>>(() => ({ x: (d) => stepAxis('x', d), y: (d) => stepAxis('y', d), z: (d) => stepAxis('z', d) }), [stepAxis]);
  /** 箭頭的說明：推拉＝「上面外推 3 格（1.5 nm）」；平移＝「往上搬 3 格（1.5 nm）」。 */
  const words = useMemo(
    () => ({
      drag: (dir: Vec3, v: number) => {
        const f = faceName(dir);
        const nm = nmText(v, ed.nmPerVoxel);
        // 拖哪一面，面板就切到哪一面（試算跟著換）
        if (ed.tool === 'push' && ed.face !== f) ed.setFace(f);
        const to = v > 0 ? dir : (dir.map((x) => -x) as Vec3);
        const lim = '';
        if (ed.tool === 'move') return `往${faceName(to)}搬 ${Math.abs(v)} 格（${nm}）${lim}`;
        return `${f}面${v > 0 ? '外推' : '內縮'} ${Math.abs(v)} 格（${nm}）${lim}`;
      },
      hover: (dir: Vec3, grow: string, shrink: string) => (ed.tool === 'move' ? `${grow}拖＝往${faceName(dir)}搬、${shrink}拖＝反方向` : `${grow}拖＝外推、${shrink}拖＝內縮`),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ed.tool, ed.nmPerVoxel, ed.face],
  );
  const working = !!ed.busy;
  const dims = ed.state?.dims ?? [0, 0, 0];

  /** 改後｜改前、復原／重做：跟著主畫面走（3D，或放大的那張切面）。 */
  const tools = (
    <>
      <Tooltip title={ed.diffCount ? '改後 ⇄ 改前' : '還沒有改動'}>
        <Segmented
          size="small"
          className="tb"
          value={mode}
          disabled={!ed.diffCount}
          onChange={(v) => setMode(v as ViewMode)}
          options={[
            { label: '改後', value: 'now' },
            { label: '改前', value: 'orig' },
          ]}
        />
      </Tooltip>
      <Space.Compact size="small" className="tb">
        <Tooltip title="復原上一步（Ctrl+Z）">
          <Button icon={<UndoOutlined />} disabled={!ed.hist.length || working} onClick={ed.undo} aria-label="復原">
            <span className="tb-text">復原</span>
          </Button>
        </Tooltip>
        <Tooltip title="重做（Ctrl+Y）">
          <Button icon={<RedoOutlined />} disabled={!ed.future.length || working} onClick={ed.redo} aria-label="重做">
            <span className="tb-text">重做</span>
          </Button>
        </Tooltip>
      </Space.Compact>
    </>
  );
  /** ‹ z = 27 › 13.5 nm */
  const slicePos = (axis: Axis) => {
    const at = cursorAt(axis);
    return (
      <>
        <Space.Compact size="small" className="slice-pos">
          <Button icon={<LeftOutlined />} onClick={() => ed.stepCursor(axis, -1)} aria-label="上一片" />
          <InputNumber size="small" min={0} max={axisMax(axis)} value={at} onChange={(v) => v !== null && setCursorAxis(axis, v)} precision={0} prefix={<span style={{ color: 'var(--c-text-3)' }}>{axis} =</span>} style={{ width: 84 }} />
          <Button icon={<RightOutlined />} onClick={() => ed.stepCursor(axis, 1)} aria-label="下一片" />
        </Space.Compact>
        <Text type="secondary" className="slice-hint" style={{ fontSize: 11 }}>
          {(at * ed.nmPerVoxel).toFixed(1)} nm
        </Text>
      </>
    );
  };
  /** 放大的切面：可縮放、平移（唯讀）；標題列有方向切換和主畫面的工具。 */
  const mainSlice = (axis: Axis) => (
    <div className="pane slice-pane big" key={axis} data-axis={axis}>
      <div className="pane-head">
        <Tooltip title="3D 放回主畫面（Esc）">
          <Button size="small" icon={<LeftOutlined />} onClick={() => setBig(null)}>
            回 3D
          </Button>
        </Tooltip>
        <Segmented size="small" value={axis} onChange={(v) => setBig(v as Axis)} options={(['z', 'y', 'x'] as Axis[]).map((a) => ({ label: AXIS_NAME[a], value: a }))} />
        {slicePos(axis)}
        <span className="grow" />
        {tools}
      </div>
      <div className="slice-body">
        <SliceFeed ed={ed} axis={axis} at={cursorAt(axis)} book={book} pv={pvLive}>
          {(d) => (
            <SliceZoom
              key={axis}
              data={d}
              vol={ed.vol}
              axis={axis}
              at={cursorAt(axis)}
              materials={ed.materials}
              cursor={ed.cursor}
              onContext={ctxInSlice}
              selBox={peek ? null : selBBox}
              onPick={pickInSlice}
              onStep={stepFns[axis]}
            />
          )}
        </SliceFeed>
      </div>
    </div>
  );
  const slice = (axis: Axis) => {
    if (big === axis) return mainSlice(axis);
    const at = cursorAt(axis);
    return (
      <div className="pane slice-pane" key={axis} data-axis={axis}>
        <div className="pane-head">
          <Text strong style={{ fontSize: 12 }}>
            {AXIS_NAME[axis]}
          </Text>
          {slicePos(axis)}
          <Tooltip title="放大這張切面（可縮放、平移）">
            <Button type="text" size="small" className="slice-zoom" icon={<ExpandOutlined />} onClick={() => setBig(axis)} aria-label={`放大 ${AXIS_NAME[axis]}`} />
          </Tooltip>
        </div>
        <div className="slice-body">
          <SliceFeed ed={ed} axis={axis} at={at} book={book} pv={pvLive}>
            {(d) => <SliceView data={d} vol={ed.vol} axis={axis} at={at} materials={ed.materials} cursor={ed.cursor} onPick={pickInSlice} onContext={ctxInSlice} onStep={stepFns[axis]} />}
          </SliceFeed>
        </div>
      </div>
    );
  };

  const pane3d = (
    <div className="pane pane-3d">
      <div className="pane-head">
        <Text strong style={{ fontSize: 12 }}>
          3D
        </Text>
        <Text type="secondary" ellipsis className="pane-sub" style={{ fontSize: 12, maxWidth: 240 }}>
          {ed.sel.size ? `已選 ${ed.selName}` : ''}
        </Text>
        <span className="grow" />
        {big ? (
          <Tooltip title="3D 放回主畫面（Esc）">
            <Button type="text" size="small" className="pane-expand" icon={<ExpandOutlined />} onClick={() => setBig(null)} aria-label="3D 放回主畫面" />
          </Tooltip>
        ) : (
          tools
        )}
      </div>
      <div className="canvas-wrap">
        <div className="legend" aria-hidden>
          <b>點一下</b>＝選結構
          <br />
          <b>拖箭頭</b>＝改（放開就完成；箭頭在每一面的中央）
          <br />
          <b>拖其他地方</b>＝轉視角
          <br />
          <b>Shift＋點</b>＝多選同材質
          <br />
          <b>右鍵</b>＝換材質
        </div>
        {ed.state && (
          <View3D
            client={ed.client}
            state={ed.state}
            model={ed.meta}
            materials={ed.materials}
            comps={ed.compByKey}
            sel={ed.sel}
            selBBox={peek ? null : selBBox}
            handleBox={peek ? null : handleBox}
            handles={peek ? null : handlePos}
            words={words}
            cursor={ed.cursor}
            mode={mode}
            tool={peek || !ed.editKeys.length || ed.ask ? null : 'handles'}
            dimOthers={ed.sel.size > 0 && !peek}
            faceOp={ed.faceOp}
            onCommit={drag.release}
            onPreview={drag.move}
            onPick={(k, cell, m) => !peek && ed.pickKey(k, cell, m)}
            onContext={ctxAtKey}
            onHover={hover.set}
            floatRef={tagRef}
            handle={view}
            busy={working}
          />
        )}
        <TooBigNote live={tooBig} />
        <div className="viewbar">
          {(
            [
              ['front', '正視', 'XY 正面（和下方第一張切面同方向）'],
              ['top', '上視', 'XZ 上視'],
              ['side', '側視', 'YZ 側面'],
              ['iso', '等角', '斜 45° 看全貌'],
              ['home', '全貌', '回到載入時的視角（H）'],
              ['fit', '對準選取', '把選取的結構放到畫面中央（F）'],
            ] as [ViewPreset, string, string][]
          ).map(([k, label, tip]) => (
            <Tooltip key={k} title={tip}>
              <Button size="small" type="text" icon={k === 'fit' ? <AimOutlined /> : undefined} disabled={k === 'fit' && !ed.sel.size} onClick={() => view.current?.setView(k)}>
                {label}
                {(k === 'fit' || k === 'home') && <kbd className="kcap">{k === 'fit' ? 'F' : 'H'}</kbd>}
              </Button>
            </Tooltip>
          ))}
        </div>
        <div ref={tagRef} className="sel-tag" style={{ display: 'none' }}>
          {ed.selName}
        </div>
        {peek && <div className="peek">改前（原始，唯讀；切回「改後」才能改）</div>}
      </div>
      <div className="pane-foot">
        <span>
          <HoverText live={hover} idle="左鍵拖＝轉視角；滾輪＝縮放；右鍵拖＝平移；Esc＝取消選取；Ctrl+A＝同材質全選；Ctrl+Z＝復原；F＝對準選取" />
        </span>
        <span className="grow" />
        <span>
          十字 ({ed.cursor[0]}, {ed.cursor[1]}, {ed.cursor[2]})
        </span>
      </div>
    </div>
  );

  /** 會讓結構整個消失的一步：先問（plan v20 §3）。 */
  const askCard = ed.ask && (
    <div className="confirm" role="alertdialog" data-testid="vanish-ask">
      <b>⚠ 這一步會讓 {ed.ask.who} 整個消失</b>
      <p>內縮之後一格都不剩（之後還是可以用「復原」救回來）。</p>
      <div className="acts">
        <Button type="primary" disabled={!ed.ask.safe} onClick={() => ed.answerAsk('safe')} data-testid="ask-safe">
          {ed.ask.safe && ed.ask.safe.kind === 'push' ? `只內縮 ${-ed.ask.safe.n} 格（保留 ${ed.ask.who}）` : '不能再少了'}
        </Button>
        <Button danger onClick={() => ed.answerAsk('force')} data-testid="ask-force">
          照做，讓 {ed.ask.who} 消失
        </Button>
        <Button onClick={() => ed.answerAsk('cancel')}>取消</Button>
      </div>
    </div>
  );

  const inspector = (
    <>
      <ActionPanel ed={ed} peek={peek} onCtx={openCtx} />
      <ChangeList ed={ed} />
      <div className={'insp-foot' + (ed.diffCount ? ' changed' : '')}>
        <span className={'dot' + (ed.diffCount ? ' warn' : '')} />
        <span className="grow foot-msg" aria-live="polite">
          {ed.last?.text ?? (ed.diffCount ? `和原始差 ${ed.diffCount.toLocaleString()} 體素` : '尚未改動')}
        </span>
        {ed.last?.canUndo && ed.hist.length > 0 && (
          <Typography.Link onClick={ed.undo} disabled={working}>
            復原
          </Typography.Link>
        )}
      </div>
    </>
  );

  return (
    <div className="app">
      {ctx && <CtxMenu ed={ed} target={ctx} onClose={closeCtx} />}
      {askCard}
      <header className="topbar">
        <Brand />
        {ed.ready && (
          <>
            <Divider type="vertical" />
            <Text type="secondary" ellipsis style={{ maxWidth: 360 }}>
              {ed.meta.name ?? '內建範例'} · {dims[0]}×{dims[1]}×{dims[2]}（{voxelCount(dims[0] * dims[1] * dims[2])} 體素）
              {ed.meta.spacing ? ` · spacing ${ed.meta.spacing.join('×')} ${ed.meta.unit === 'um' ? 'µm' : 'nm'}` : ''}
            </Text>
          </>
        )}
        <div className="grow" />
        {/* 範例還在載入時先不給按：同時只能載入一個（loadVolume 會直接略過第二個） */}
        <Dropdown
          disabled={!ed.ready}
          menu={{
            items: [
              { key: 'vti', label: '.vti（UInt8 CellData）' },
              { key: 'npy', label: '.npy（uint8，shape Z×Y×X）' },
            ],
            onClick: ({ key }) => void ed.exportFile(key as 'vti' | 'npy'),
          }}
        >
          <Button icon={<DownloadOutlined />} aria-label="匯出" style={{ marginRight: 8 }}>
            <span className="btn-text">匯出</span>
          </Button>
        </Dropdown>
        <Button icon={<UploadOutlined />} onClick={() => setUploadOpen(true)} disabled={!ed.ready && !bootErr} aria-label="上傳 .vti">
          <span className="btn-text">上傳 .vti</span>
        </Button>
      </header>
      {ed.ready ? (
      <div className="body">
        {leftOpen ? (
          <>
            <WithLive live={leftW}>{(w) => <StructureList ed={ed} width={w} onCollapse={() => setLeftOpen(false)} onCtx={openCtx} />}</WithLive>
            <WithLive live={leftW}>{(w) => <Resizer label="左欄寬度" value={w} min={180} max={420} onDrag={(dx) => leftW.set(Math.max(180, Math.min(420, leftW.get() + dx)))} />}</WithLive>
          </>
        ) : (
          <button type="button" className="rail left" onClick={() => setLeftOpen(true)} title="展開結構清單" aria-label="展開結構清單">
            <DoubleRightOutlined />
            <span>結構{ed.sel.size ? `（已選 ${ed.sel.size}）` : ''}</span>
          </button>
        )}
        <main className="stage" id="stage">
          <BusyBar ed={ed} />
          <div className={'canvas-area' + (big ? ` enlarged big-${big}` : '')}>
            {pane3d}
            {!big && (
              <button type="button" className={'slices-bar' + (slicesOpen ? ' open' : '')} onClick={() => setSlicesOpen(!slicesOpen)} aria-expanded={slicesOpen} title={slicesOpen ? '收合 2D 切面' : '展開 2D 切面'}>
                <RightOutlined className="chev" />
                <b>2D 切面</b>
                <small>XY 正面 · XZ 上視 · YZ 側面（點一下{slicesOpen ? '收合' : '展開'}）</small>
              </button>
            )}
            {(slicesOpen || big) && <div className="slices">{(['z', 'y', 'x'] as Axis[]).map(slice)}</div>}
          </div>
        </main>
        {rightOpen ? (
          <>
            <WithLive live={rightW}>{(w) => <Resizer label="右欄寬度" value={w} min={300} max={560} onDrag={(dx) => rightW.set(Math.max(300, Math.min(560, rightW.get() - dx)))} />}</WithLive>
            <WithLive live={rightW}>
              {(w) => (
                <aside className="inspector simple" style={{ width: w }}>
                  <Tooltip title="收合動作面板" placement="left">
                    <Button type="text" size="small" className="fold" icon={<DoubleRightOutlined />} onClick={() => setRightOpen(false)} aria-label="收合動作面板" />
                  </Tooltip>
                  {inspector}
                </aside>
              )}
            </WithLive>
          </>
        ) : (
          <button type="button" className="rail right" onClick={() => setRightOpen(true)} title="展開動作面板" aria-label="展開動作面板">
            <DoubleLeftOutlined />
            <span>要做什麼 · 改了哪些{ed.hist.length ? `（${ed.hist.length} 步）` : ''}</span>
          </button>
        )}
      </div>
      ) : (
        <div className="boot" role={bootErr ? 'alert' : 'status'}>
          {bootErr ? (
            <>
              <Text type="danger">範例載入失敗：{bootErr}</Text>
              <Space>
                <Button onClick={boot}>重試</Button>
                <Button type="primary" icon={<UploadOutlined />} onClick={() => setUploadOpen(true)}>
                  上傳 .vti
                </Button>
              </Space>
            </>
          ) : (
            <>
              <Spin size="small" />
              <span>載入範例中…</span>
            </>
          )}
        </div>
      )}
      <Modal title="上傳 .vti / .npy" open={uploadOpen} onCancel={() => setUploadOpen(false)} footer={null} width={640} destroyOnHidden>
        <UploadPanel ed={ed} onDone={() => setUploadOpen(false)} />
      </Modal>
    </div>
  );
}
