// 右欄上半（plan v17 §5.1、§5.3、§5.5）：兩個動作、哪一面、兩顆動作鈕、每次 n 格、這一步會帶動誰、試算的說明。換材質在右鍵選單。
import { useEffect, useState } from 'react';
import { Button, InputNumber, Typography } from 'antd';
import type { Comp } from './model';
import { Swatch } from '../../ui/Swatch';
import { type Editor, STEP_MAX, type Tool } from './editor';
import { FACES, type FaceName, faceOf, namesOf, nmText } from './stepWords';
import type { OpenCtx } from './CtxMenu';

const { Text } = Typography;

const TOOLS: { k: Tool; label: string }[] = [
  { k: 'push', label: '推拉一面' },
  { k: 'move', label: '整塊平移' },
];
/** 平移的六顆方向鍵的排列（3 × 2）。 */
const DPAD: FaceName[] = ['上', '左', '前', '下', '右', '後'];

function Kbd({ children }: { children: string }) {
  return <kbd className="kcap">{children}</kbd>;
}

export function ActionPanel({ ed, peek, onCtx }: { ed: Editor; peek: boolean; onCtx: OpenCtx }) {
  const sel = ed.selComps.length > 0;
  const off = !sel || peek;
  const same = ed.selMat === null ? 0 : ed.comps.filter((c) => c.mat === ed.selMat).length;
  const n = ed.stepN;
  const p = ed.probe;
  const working = !!ed.busy;
  // 試算超過 300 ms 還沒回來：寫「計算中…」（plan v17 §9；結果回來之前按鈕照常可按，真正套用時 Worker 仍會擋）
  const waiting = sel && !peek && !p;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return;
    const t = setTimeout(() => setSlow(true), 300);
    return () => clearTimeout(t);
  }, [waiting, ed.version, ed.face, ed.tool]);

  // 這一步會帶動誰：同材質的合成一行（「TiN ×9」）
  const rows: { comps: Comp[] }[] = [];
  if (p && sel && ed.tool === 'push')
    for (const k of p.follow) {
      const c = ed.compByKey.get(k);
      if (!c) continue;
      const row = rows.find((r) => r.comps[0].mat === c.mat);
      if (row) row.comps.push(c);
      else rows.push({ comps: [c] });
    }
  const lines: { text: string; warn?: boolean }[] = [];
  // 簡化版（plan v24 §3.6）：不算「最多幾格」；只提醒內縮幾格會讓選到的結構整個消失
  if (p && sel && ed.tool === 'push' && p.vanishAt)
    lines.push({ text: p.vanishAt > 1 ? `內縮 ${p.vanishAt} 格 ${ed.selName} 就會整個消失（會先問你）` : `再內縮 ${ed.selName} 就會整個消失（會先問你）`, warn: true });
  return (
    <div className={'panel' + (off ? ' off' : '')} data-testid="action-panel">
      <div className="sec-title">
        要做什麼{sel && <small>：{ed.selName}</small>}
        {sel && ed.selComps.length < same && (
          <Typography.Link className="all-same" onClick={ed.selectSame}>
            選全部 {ed.matName(ed.selMat!)}（{same}）
          </Typography.Link>
        )}
      </div>
      {!sel && <div className="empty">先在 3D、切面或左邊的清單點一個結構</div>}
      {peek && sel && <div className="empty">正在看「改前」：切回「改後」才能改</div>}
      <div className="tools" role="radiogroup" aria-label="要做什麼">
        {TOOLS.map((t) => (
          <button key={t.k} type="button" role="radio" aria-checked={ed.tool === t.k} className={ed.tool === t.k ? 'on' : ''} onClick={() => ed.setTool(t.k)} disabled={off}>
            {t.label}
          </button>
        ))}
      </div>

      {ed.tool === 'push' && (
        <>
          <div className="row">
            <div className="lbl">哪一面（或直接點 3D 上的箭頭）</div>
            <div className="faces">
              {FACES.map((f) => (
                <button key={f.name} type="button" className={f.name === ed.face ? 'on' : ''} onClick={() => ed.setFace(f.name)} disabled={off} aria-pressed={f.name === ed.face}>
                  {f.name}
                  <Kbd>{f.cap}</Kbd>
                </button>
              ))}
            </div>
          </div>
          <div className="row two">
            <Button block disabled={off || working} onClick={() => ed.push(ed.face, -n)} data-testid="shrink">
              {ed.face}面內縮 {n} 格<Kbd>－</Kbd>
            </Button>
            <Button type="primary" block disabled={off || working} onClick={() => ed.push(ed.face, n)} data-testid="grow">
              {ed.face}面外推 {n} 格<Kbd>＋</Kbd>
            </Button>
          </div>
        </>
      )}

      {ed.tool === 'move' && (
        <div className="row">
          <div className="lbl">往哪邊搬（按一下搬一次，或在 3D 上拖箭頭）</div>
          <div className="dpad">
            {DPAD.map((f) => (
              <button key={f} type="button" disabled={off || working} onClick={() => ed.move(f, n)}>
                {f}
                <Kbd>{faceOf(f).cap}</Kbd>
              </button>
            ))}
          </div>
        </div>
      )}

      <>
          <div className="row step">
            每次
            <InputNumber size="small" min={1} max={STEP_MAX} value={n} precision={0} onChange={(v) => v !== null && ed.setStepN(v)} disabled={off} style={{ width: 64 }} aria-label="每次幾格" />
            格 ＝ {nmText(n, ed.nmPerVoxel)}
          </div>
          {ed.tool === 'push' && (
            <div className="row">
              <div className="lbl">這一步會帶動誰（外面包著的材質全部跟著移動）</div>
              <div className="who" aria-live="polite" data-testid="who">
                {waiting && slow ? (
                  <div>計算中…</div>
                ) : (
                  <>
                    {p && !rows.length && <div className="ln">這個方向沒有其他結構會被帶動。</div>}
                    {rows.map(({ comps }) => {
                      const keys = comps.map((c) => c.key);
                      const name = namesOf(comps, ed.matName);
                      return (
                        <div key={keys.join()} className="aff" title={comps.map((c) => c.label).join('、')} onContextMenu={(e) => (e.preventDefault(), onCtx(keys, e.clientX, e.clientY))}>
                          <Swatch fill={ed.materials.find((m) => m.id === comps[0].mat)?.color ?? '#ccc'} size={12} />
                          <span className="nm">{name}</span>
                          <span className="chip follow">跟著移動</span>
                        </div>
                      );
                    })}
                    {lines.map((l) => (
                      <div key={l.text} className={'ln' + (l.warn ? ' warn' : '')}>
                        {l.text}
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>
          )}
      </>
      <div className="hint">換材質：在結構上按<b>右鍵</b></div>

      {!off && working && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          計算中…
        </Text>
      )}
    </div>
  );
}
