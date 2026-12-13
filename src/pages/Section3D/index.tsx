// 簡化版的頁面（plan v26 工作包 U）：頂端列、左欄結構、中間 3D。編輯只用 3D 上的箭頭拖拉；沒有 2D 切面、沒有右側欄。
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Divider, Dropdown, Modal, Segmented, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { AimOutlined, DoubleRightOutlined, DownloadOutlined, RedoOutlined, UndoOutlined, UploadOutlined } from '@ant-design/icons';
import { type Vec3, sameBBox } from './model';
import { type Editor, type Op, type Tool, useEditor } from './editor';
import { BusyBar } from './BusyBar';
import { type LiveValue, useLive, useLiveValue } from '../../ui/liveValue';
import type { Ghost, ViewMode, ViewPreset, View3DHandle } from './views';
import { View3D, preloadViews } from './views.lazy';
import { overlayOpen, typingIn, usePersisted } from '../../ui/persist';
import { useEvent } from '../../ui/useEvent';
import { useStable } from '../../ui/stable';
import { countRender } from '../../ui/memoEd';
import { Resizer } from '../../ui/Resizer';
import { StructureList } from './StructureList';
import { UploadPanel } from './UploadPanel';
import { type CtxTarget, CtxMenu } from './CtxMenu';
import { faceName, nmText } from './stepWords';

const { Text } = Typography;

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

/** 手停多久才請擁有者算精確結果（plan v26 W1）。 */
const PREVIEW_PAUSE_MS = 250;

/**
 * 拖拉預覽（plan v24 §3.6；plan v26 W1）：按下箭頭開一個工作階段。拖的時候不送計算，3D 只畫示意（ghost）；
 * 格數停在同一個值 PREVIEW_PAUSE_MS 才送 to(n)。格數又變了：正在算的那一個取消（工作階段退回上一個做完的格數），重新計時。
 * 平移換了方向、換了結構就重開。放開：最後的 n 還沒算就先送，再「套用預覽」；示意留到這一步做完。
 */
function usePreviewDrag(ed: Editor, tooBig: LiveValue<boolean>, ghost: LiveValue<Ghost | null>) {
  const st = useRef({
    sig: '',
    kind: 'push' as 'push' | 'translate',
    dir: [0, 0, 0] as Vec3,
    /** 目前拖到的格數。 */
    n: 0,
    inflight: false,
    /** 正在算的那一個 to 的格數。 */
    flyN: null as number | null,
    pending: null as number | null,
    /** 擁有者那邊工作階段目前所在的格數（最後一個算完的 to）；null＝還沒有。 */
    exactN: null as number | null,
    timer: null as ReturnType<typeof setTimeout> | null,
  });
  const sigOf = (op: Op) => (op.kind === 'material' ? '' : `${op.kind}|${op.keys.join(',')}|${op.dir.join()}`);
  const nOf = (op: Op) => (op.kind === 'material' ? 0 : op.n);
  const clearTimer = () => {
    const S = st.current;
    if (S.timer) clearTimeout(S.timer);
    S.timer = null;
  };
  const showGhost = (n: number, exact: boolean, big = false) => {
    const S = st.current;
    ghost.set(n ? { kind: S.kind, dir: S.dir, n, exact, big } : null);
  };
  const send = (n: number) => {
    const S = st.current;
    S.inflight = true;
    S.flyN = n;
    const sig = S.sig;
    ed.client.preview.to(n).then(
      (r) => {
        if (st.current.sig !== sig) return;
        S.exactN = n;
        tooBig.set(!r.meshed);
        // 現在拖到的就是這一格：精確結果回來了（被擋住時示意縮回做得到的格數）
        if (S.n === n) {
          const done = Math.sign(n) * r.done;
          showGhost(done, r.meshed, !r.meshed);
        }
      },
      () => {},
    ).finally(() => {
      S.inflight = false;
      S.flyN = null;
      if (S.sig === sig && S.pending !== null) {
        const p = S.pending;
        S.pending = null;
        if (p !== S.exactN) send(p);
      }
    });
  };
  const stop = (keepGhost = false) => {
    const S = st.current;
    clearTimer();
    if (!S.sig) return;
    S.sig = '';
    S.pending = null;
    S.exactN = null;
    S.n = 0;
    tooBig.set(false);
    if (!keepGhost) ghost.set(null);
    ed.setDragging(false);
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
      if (S.inflight) ed.client.preview.abortTo();
      clearTimer();
      S.sig = sig;
      S.kind = op.kind;
      S.dir = op.dir;
      S.exactN = null;
      S.pending = null;
      S.n = 0;
      ed.setDragging(true);
      void ed.client.preview.start({ keys: op.keys, kind: op.kind, dir: op.dir }).catch(() => {});
    }
    const n = nOf(op);
    if (n === S.n) return;
    S.n = n;
    clearTimer();
    S.pending = null;
    if (n === S.exactN && !S.inflight) {
      // 回到剛算過的格數：預覽圖層就是它
      showGhost(n, !tooBig.get(), tooBig.get());
      return;
    }
    showGhost(n, false);
    if (S.inflight && S.flyN !== n) ed.client.preview.abortTo();
    S.timer = setTimeout(() => {
      S.timer = null;
      if (S.n !== n) return;
      if (S.inflight) S.pending = n;
      else send(n);
    }, PREVIEW_PAUSE_MS);
  };
  /** 放開：同一個工作階段就提交它；要先問（會整個消失）或沒有工作階段就照一般的方式。 */
  const release = async (op: Op) => {
    const S = st.current;
    clearTimer();
    const same = S.sig && S.sig === sigOf(op);
    if (!same) {
      if (S.sig) ed.client.preview.cancel();
      stop();
      void ed.commitAsk(op);
      return;
    }
    // 內縮：先確認會不會讓結構整個消失（試算還沒有就當場要）
    const v = await ed.vanishCheck(op);
    if (S.sig !== sigOf(op)) return; // 等試算的時候已經開始下一次拖拉
    if (v) {
      ed.client.preview.cancel();
      stop();
      ed.askVanish(op, v);
      return;
    }
    const n = nOf(op);
    // 最後的 n 還沒算（也不是正在算的那一個）就先送；擁有者依序處理，提交一定在它之後
    if (S.exactN !== n && S.flyN !== n) void ed.client.preview.to(n).catch(() => {});
    S.pending = null;
    // 示意留到這一步做完（主圖層換成新結果）
    stop(true);
    void ed.commitPreview(op).finally(() => {
      if (!st.current.sig) ghost.set(null);
    });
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

/** 拖箭頭要做哪一種（plan v26 工作包 U：原本在右側欄）。 */
const TOOLS: { label: string; value: Tool }[] = [
  { label: '推拉一面', value: 'push' },
  { label: '整塊平移', value: 'move' },
];

export default function Section3DPage() {
  const ed = useEditor();
  useLayoutEffect(() => countRender('Section3DPage'));
  const leftW = useLiveWidth('leftW', 240);
  const hover = useLiveValue<string | null>(null);
  // 左欄可以收合（plan v19 §3.3）；記在 localStorage。
  const [leftOpen, setLeftOpen] = usePersisted('leftOpen', true);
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
  /** 改後／改前（plan v17 §5.8）。 */
  const mode: ViewMode = ed.mode;
  const setMode = ed.setMode;
  const peek = mode === 'orig';
  const view = useRef<View3DHandle | null>(null);
  const tagRef = useRef<HTMLDivElement>(null);

  // ---- 拖拉預覽：擁有者的工作階段（plan v24 §3.6） ----
  const tooBig = useLiveValue(false);
  const ghost = useLiveValue<Ghost | null>(null);
  const drag = usePreviewDrag(ed, tooBig, ghost);
  useEffect(() => {
    // 換模型、切「改前」：預覽收掉
    drag.move(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在換模型或切模式時收掉預覽，不隨 drag 物件重跑
  }, [ed.meta, mode]);

  // ---- 剛做完一步：改到的外框閃一下 ----
  useEffect(() => {
    if (!ed.last?.box || mode !== 'now') return;
    view.current?.flash();
    view.current?.stepBox(ed.last.box);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在新的一步完成時閃一下，不隨 mode 重跑
  }, [ed.last]);
  // 沒有改動時「改前」沒有意義
  useEffect(() => {
    if (mode === 'orig' && !ed.diffCount) setMode('now');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setMode 取自 ed.setMode，是穩定的 setter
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
  /** 箭頭的說明：推拉＝「上面外推 3 格（1.5 nm）」；平移＝「往上搬 3 格（1.5 nm）」。 */
  const words = useMemo(
    () => ({
      drag: (dir: Vec3, v: number) => {
        const f = faceName(dir);
        const nm = nmText(v, ed.nmPerVoxel);
        const to = v > 0 ? dir : (dir.map((x) => -x) as Vec3);
        if (ed.tool === 'move') return `往${faceName(to)}搬 ${Math.abs(v)} 格（${nm}）`;
        return `${f}面${v > 0 ? '外推' : '內縮'} ${Math.abs(v)} 格（${nm}）`;
      },
      hover: (dir: Vec3, grow: string, shrink: string) => (ed.tool === 'move' ? `${grow}拖＝往${faceName(dir)}搬、${shrink}拖＝反方向` : `${grow}拖＝外推、${shrink}拖＝內縮`),
    }),
    [ed.tool, ed.nmPerVoxel],
  );
  const working = !!ed.busy;
  const dims = ed.state?.dims ?? [0, 0, 0];

  /** 推拉｜平移、改後｜改前、復原／重做。 */
  const tools = (
    <>
      <Tooltip title="拖箭頭要做哪一種">
        <Segmented size="small" className="tb" value={ed.tool} disabled={peek} onChange={(v) => ed.setTool(v as Tool)} options={TOOLS} data-testid="tool-switch" />
      </Tooltip>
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

  const idleText = ed.last?.text ?? (ed.diffCount ? `和原始差 ${ed.diffCount.toLocaleString()} 體素` : '左鍵拖＝轉視角；滾輪＝縮放；右鍵拖＝平移；Esc＝取消選取；Ctrl+A＝同材質全選；Ctrl+Z＝復原；F＝對準選取');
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
        {tools}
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
            mode={mode}
            tool={peek || !ed.editKeys.length || ed.ask ? null : 'handles'}
            dimOthers={ed.sel.size > 0 && !peek}
            faceOp={ed.faceOp}
            onCommit={drag.release}
            onPreview={drag.move}
            ghost={ghost}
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
              ['front', '正視', 'XY 正面'],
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
      <div className={'pane-foot' + (ed.diffCount ? ' changed' : '')}>
        <span className="foot-msg" aria-live="polite">
          <HoverText live={hover} idle={idleText} />
        </span>
        <span className="grow" />
        {ed.last?.canUndo && ed.hist.length > 0 && (
          <Typography.Link onClick={ed.undo} disabled={working}>
            復原
          </Typography.Link>
        )}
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
            <div className="canvas-area">{pane3d}</div>
          </main>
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
