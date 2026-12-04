/**
 * 唯一的反馈通道：一句话 + 最多一次撤销（design §1 P4、§2 撤销预算）。
 * 不做横幅队列、不做成功动效——记账软件记错了才是大事，所以撤销按钮比文案更显眼。
 */
import { useEffect, useState } from 'react';
import { Undo2 } from 'lucide-react';
import { invalidate } from './live';
import type { DaySettle } from '../db/diff';

export interface ToastAction { label: string; run: () => void | Promise<void> }
export interface ToastItem { id: number; text: string; action?: ToastAction }

let seq = 0;
let items: ToastItem[] = [];
const listeners = new Set<(list: ToastItem[]) => void>();
const emit = () => { for (const fn of [...listeners]) fn([...items]); };

export function closeToast(id: number): void {
  items = items.filter(t => t.id !== id);
  emit();
}

/** 撤销窗口 5 秒：过了就只剩「再手动改回来」，不给无限期的后悔药 */
export function toast(text: string, action?: ToastAction): number {
  const id = ++seq;
  items = [...items, { id, text, action }].slice(-3);
  emit();
  window.setTimeout(() => closeToast(id), action ? 5000 : 2600);
  return id;
}

/** 破坏性动作的标准收尾：写库函数返回 revert，这里把它接成撤销按钮 */
export async function undoable(text: string, revert: () => Promise<void>): Promise<void> {
  invalidate();
  toast(text, {
    label: '撤销',
    run: async () => { await revert(); invalidate(); },
  });
}

export function settlementToast(text: string, rollover?: DaySettle['rollover']): void {
  if (!rollover) { toast(text); return; }
  invalidate();
  toast(text + ' · ' + rollover.count + ' 件顺延到 ' + rollover.date.slice(5).replace('-', '/'), {
    label: '撤销顺延',
    run: async () => {
      try { await rollover.revert(); }
      catch { toast('这次未能撤销，请核对下一天的清单。'); }
      finally { invalidate(); }
    },
  });
}

export function ToastHost() {
  const [list, setList] = useState<ToastItem[]>([]);
  useEffect(() => {
    listeners.add(setList);
    return () => { listeners.delete(setList); };
  }, []);
  if (!list.length) return null;
  return (
    <div className="toast-host" role="status" aria-live="polite">
      {list.map(t => (
        <div className="toast card pop" key={t.id}>
          <span className="grow">{t.text}</span>
          {t.action && (
            <button
              className="btn chip"
              type="button"
              onClick={() => { void t.action?.run(); closeToast(t.id); }}
            >
              <Undo2 size={13} aria-hidden />{t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
