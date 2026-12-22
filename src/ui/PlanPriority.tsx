import type { PlanPriority, PlanSlotRow } from '../types';
import { RotateCw } from 'lucide-react';
import { nowMinutes, toHM } from '../core/date';
import { setPlanPriority, setPlanReminder } from '../db/task';
import { isAndroid } from '../core/native';
import { runAction } from './live';
import { toast, undoable } from './toast';

const LABELS: Record<PlanPriority, string> = { must: '必须做', important: '重要', normal: '普通' };

export function PriorityMark({ priority }: { priority?: PlanPriority }) {
  return priority === 'must' || priority === 'important'
    ? <span className="chip chip-sm priority-mark" data-priority={priority}>{LABELS[priority]}</span> : null;
}

// 排序会立即移走已完成的行，仅保留一个不可交互的标记作为消散动画。
export function fadeMissMark(button: HTMLElement) {
  const mark = button.closest('li')?.querySelector<HTMLElement>('.repeat-miss');
  if (!mark || !window.matchMedia || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rect = mark.getBoundingClientRect();
  if (!rect.width || rect.bottom < 0 || rect.top > window.innerHeight) return;
  const copy = mark.cloneNode(true) as HTMLElement;
  copy.setAttribute('aria-hidden', 'true');
  copy.classList.remove('repeat-miss');
  copy.classList.add('miss-fade');
  copy.style.left = rect.left + 'px';
  copy.style.top = rect.top + 'px';
  document.body.append(copy);
  window.setTimeout(() => copy.remove(), 480);
}

export function MissMark({ count = 0 }: { count?: number }) {
  return count >= 2 ? <span className="chip chip-sm repeat-miss">已 {count} 次没做</span> : null;
}

export function ShiftMark({ count = 0 }: { count?: number }) {
  return count >= 2 ? <span className="chip chip-sm repeat-shift"><RotateCw size={12} aria-hidden="true" />顺延 {count} 次</span> : null;
}

export function PriorityField({ value, onChange, disabled }: {
  value: PlanPriority; onChange: (value: PlanPriority) => void; disabled?: boolean;
}) {
  return <label className="field field--sm">
    <span className="field__label">重要度</span>
    <select className="input" value={value} disabled={disabled} onChange={event => onChange(event.target.value as PlanPriority)}>
      {Object.entries(LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  </label>;
}

export function EditPlanPriority({ slot }: { slot: PlanSlotRow }) {
  return <PriorityField value={slot.priority ?? 'normal'} onChange={async priority => {
    try {
      const revert = await runAction(() => setPlanPriority(slot.id, priority));
      if (revert) await undoable('重要度已改为「' + LABELS[priority] + '」', revert);
      else toast('这条计划已结账或已移除，请刷新后查看');
    } catch {
      toast('没能保存重要度，请重试');
    }
  }} />;
}

export function EditMustReminder({ slot }: { slot: PlanSlotRow }) {
  if (!isAndroid() || slot.priority !== 'must') return null;
  async function save(time?: string) {
    try {
      const revert = await runAction(() => setPlanReminder(slot.id, time));
      if (!revert) return;
      const next = await import('./mustNotify').then(module => module.syncMustNotifications()).catch(() => null);
      const at = next?.bySlot.get(slot.id);
      const message = at != null ? '下次提醒 · ' + toHM(nowMinutes(new Date(at)))
        : next == null ? '时间已保存，系统提醒同步失败'
          : next.enabled ? '时间已保存，当前没有待发提醒' : '时间已保存，开启手机通知后生效';
      await undoable(message, revert);
    } catch {
      toast('没能保存提醒时间，请重试');
    }
  }
  return <div className="col gap8">
    <label className="field field--sm">
      <span className="field__label">通知时间</span>
      <input className="input num" type="time" value={slot.remind_at ?? ''} onChange={event => void save(event.target.value || undefined)} />
    </label>
    {slot.remind_at ? <button type="button" className="btn btn--sm btn--quiet" onClick={() => void save()}>恢复默认时间</button>
      : <span className="meta">{slot.start_time ? '默认提前 15 分钟提醒' : '默认 16:30 合并提醒'}</span>}
  </div>;
}
