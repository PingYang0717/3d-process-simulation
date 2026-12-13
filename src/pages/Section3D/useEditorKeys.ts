// 鍵盤：復原、重做、同材質全選、Esc 取消選取（v26：編輯只用拖拉，沒有鍵盤推拉）。
import { useEffect } from 'react';
import { overlayOpen, typingIn } from '../../ui/persist';

export function useEditorKeys({ undo, redo, selectSame, clearSel }: { undo: () => unknown; redo: () => unknown; selectSame: () => void; clearSel: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typingIn(e.target) || overlayOpen()) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) void redo();
        else void undo();
        return;
      }
      if (mod && k === 'y') {
        e.preventDefault();
        void redo();
        return;
      }
      if (mod && k === 'a') {
        e.preventDefault();
        selectSame();
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === 'Escape') {
        clearSel();
        return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, selectSame, clearSel]);
}
