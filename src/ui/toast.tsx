/**
 * 唯一的反馈通道：一句话 + 最多一次撤销（design §1 P4、§2 撤销预算）。
 * 成功动效只附在原有回执中，撤销按钮始终可点。
 */
import { useEffect, useState } from 'react';
import { Check, Undo2 } from 'lucide-react';
import { invalidate } from './live';
import type { DaySettle } from '../db/diff';

type Moment = 'normal' | 'important' | 'must' | 'goal' | 'close';
export interface ToastAction { label: string; run: () => void | Promise<void> }
export interface ToastItem { id: number; text: string; progress?:string; action?: ToastAction; saved?: boolean; moment?: Moment }

let seq = 0;
let items: ToastItem[] = [];
const listeners = new Set<(list: ToastItem[]) => void>();
const emit = () => { for (const fn of [...listeners]) fn([...items]); };

export function closeToast(id: number): void {
  items = items.filter(t => t.id !== id);
  emit();
}

/** 撤销窗口 5 秒：过了就只剩「再手动改回来」，不给无限期的后悔药 */
export function toast(text: string, action?: ToastAction, saved = false, moment?: Moment, progress?:string): number {
  const id = ++seq;
  if (moment && moment !== 'close') {
    try {
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) navigator.vibrate?.(12);
    } catch { /* 没有触觉支持时仍正常显示回执。 */ }
  }
  items = [...items, { id, text, action, saved, moment, progress }].slice(-2);
  emit();
  window.setTimeout(() => closeToast(id), action ? 5000 : 2600);
  return id;
}

/** 破坏性动作的标准收尾：写库函数返回 revert，这里把它接成撤销按钮 */
export async function undoable(text: string, revert: () => Promise<void>, moment?: Moment, progress?:string): Promise<void> {
  invalidate();
  toast(text, {
    label: '撤销',
    run: async () => { await revert(); invalidate(); },
  }, true, moment, progress);
}

export function settlementToast(text: string, rollover?: DaySettle['rollover'], moment?: 'close'): void {
  if (!rollover) { toast(text, undefined, true, moment); return; }
  invalidate();
  toast(text + ' · ' + rollover.count + ' 件顺延到 ' + rollover.date.slice(5).replace('-', '/'), {
    label: '撤销顺延',
    run: async () => {
      try { await rollover.revert(); }
      catch { toast('这次未能撤销，请核对下一天的清单。'); }
      finally { invalidate(); }
    },
  }, true, moment);
}

function MomentIcon({ kind }: { kind: Moment }) {
  return <svg className="moment" data-kind={kind} width="24" height="24" viewBox="0 0 24 24"
    stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'close' ? <>
      <rect x="5" y="3" width="14" height="18" rx="2" fill="var(--surface)" />
      <path className="moment-cover" d="M5 3h14v18H5Z" fill="var(--accent)" />
      <path d="M8 4v16" opacity=".6" strokeWidth="1" stroke="var(--on-accent)" />
      <path d="m10 12 2 2 4-5" stroke="var(--on-accent)" className="moment-tick" />
    </> : <>
      {kind === 'goal' && <path className="moment-seal" d="M7 16 5 23l7-3 7 3-2-7M12 2a8 8 0 1 1 0 16 8 8 0 1 1 0-16Z" />}
      {(kind === 'must' || kind === 'goal') && <g className="moment-rays">
        {[0, 60, 120, 180, 240, 300].map(a => <path key={a} transform={'rotate(' + a + ' 12 12)'} d="M12 1v2" />)}
      </g>}
      <path className="moment-tick" d={kind === 'goal' ? 'm8 10 3 3 5-6' : 'm4 12 5 5L20 6'} />
    </>}
  </svg>;
}

export function ToastHost({ inSheet = false }: { inSheet?: boolean }) {
  const [list, setList] = useState(items);
  useEffect(() => {
    listeners.add(setList);
    setList(items);
    return () => { listeners.delete(setList); };
  }, []);
  if (!list.length) return null;
  return (
    <div className={'toast-host' + (inSheet ? ' toast-host--sheet' : '')} role="status" aria-live="polite">
      {list.map(t => (
        <div className={'toast card pop' + (t.saved ? ' toast--saved' : '')} key={t.id}>
          {t.moment ? <MomentIcon kind={t.moment} /> : t.saved && <Check size={16} aria-hidden="true" />}
          <span className="grow task-title">{t.text}</span>
          {t.progress && <a className="chip" onClick={()=>closeToast(t.id)} href={t.progress}>记进展</a>}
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
