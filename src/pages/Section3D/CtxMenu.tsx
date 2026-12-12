// 右鍵選單：換材質（簡化版不做固定）。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Comp, isVoid } from '../../volume/volume';
import { Swatch } from '../../ui/Swatch';
import type { Editor } from './editor';
import { namesOf } from './stepWords';

export interface CtxTarget {
  x: number;
  y: number;
  keys: string[];
}
/** 在結構上按右鍵：多選時在其中一個上按＝整批一起。 */
export type OpenCtx = (keys: string[], x: number, y: number) => void;

/** 右鍵選單：換材質（點一下就換）。不改變目前的選取。 */
export function CtxMenu({ ed, target, onClose }: { ed: Editor; target: CtxTarget; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: target.x, top: target.y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos({ left: Math.max(8, Math.min(target.x, innerWidth - el.offsetWidth - 8)), top: Math.max(8, Math.min(target.y, innerHeight - el.offsetHeight - 8)) });
  }, [target]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('wheel', onClose, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('wheel', onClose, true);
    };
  }, [onClose]);
  const comps = target.keys.map((k) => ed.compByKey.get(k)).filter((c): c is Comp => !!c);
  if (!comps.length) return null;
  const keys = comps.map((c) => c.key);
  const mat = ed.materials.find((m) => m.id === comps[0].mat);
  return (
    <div className="ctx" ref={ref} style={pos} role="menu" data-testid="ctx-menu" onContextMenu={(e) => e.preventDefault()}>
      <div className="hd">
        <Swatch fill={mat?.color ?? '#ccc'} size={12} />
        {namesOf(comps, ed.matName)}
      </div>
      <div className="sec">換材質</div>
      <div className="mats" data-testid="ctx-mats">
        {ed.materials
          .filter((m) => m.id !== 0)
          .map((m) => {
            const now = comps.every((c) => c.mat === m.id);
            return (
              <button key={m.id} type="button" role="menuitem" className={now ? 'cur' : ''} disabled={now} title={now ? '目前的材質' : `換成 ${m.name}`} onClick={() => (ed.setMaterial(m.id, keys), onClose())}>
                <Swatch fill={m.color} isVoid={isVoid(m.id)} size={12} />
                <span className="nm">{m.name}</span>
                {now && <span className="ck">✓</span>}
              </button>
            );
          })}
      </div>
    </div>
  );
}
