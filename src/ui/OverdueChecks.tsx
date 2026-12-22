import { useState } from 'react';
import { Clock } from 'lucide-react';
import { dayView, overduePlanChecks, type DayView } from '../db/day';
import { addDays } from '../core/date';
import { deferPlanCheck, deferredPlanChecks } from '../db/notify';
import { JudgeActions, rule, type ManualResult } from './JudgeCard';
import { runAction, useLive } from './live';
import { Sheet } from './sheet';
import { toast, undoable } from './toast';

export function OverdueChecks({ view, now }: { view: DayView; now: Date }) {
  const previous = addDays(view.date, -1);
  const { data } = useLive(async () => {
    const [earlier, todayDeferred, earlierDeferred] = await Promise.all([
      dayView(previous), deferredPlanChecks(view.date), deferredPlanChecks(previous),
    ]);
    return { earlier, todayDeferred, earlierDeferred };
  }, [view.date], null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState<{ id: string; action: ManualResult | 'defer' } | null>(null);
  const items = data ? [
    ...overduePlanChecks(view, now).filter(({ slot }) => !data.todayDeferred.has(slot.id)),
    ...overduePlanChecks(data.earlier, now).filter(({ slot }) => !data.earlierDeferred.has(slot.id)),
  ].sort((a, b) => b.due - a.due) : [];

  async function save(id: string, kind: ManualResult | 'defer', action: () => Promise<unknown>) {
    if (saving) return;
    setSaving({ id, action: kind });
    try {
      await action();
    } catch {
      toast('这次没保存成功，请再试一次');
    } finally {
      setSaving(null);
    }
  }

  return <>
    {items.length > 0 && <div className="nudge overdue-checks">
      <Clock size={16} aria-hidden="true" />
      <span className="nudge__text" role="status">{items.length} 件事已过计划时间</span>
      <button className="btn btn--sm btn--text" type="button" onClick={() => setOpen(true)}>确认状态</button>
    </div>}
    <Sheet open={open} title="已过计划时间的事项" actionFeedback dismissible={!saving} onClose={() => setOpen(false)}>
      <p className="meta" role="status">{items.length ? '还有 ' + items.length + ' 件待确认' : '待确认事项已处理完'}</p>
      <ul className="judge-list">
        {items.map(({ slot, item }) => <li key={slot.id} className="judge card" aria-busy={saving?.id === slot.id}>
          <div className="judge__row">
            <strong className="task-title">{item.title}</strong>
            <span className="judge__time meta num">{slot.end_time ? '计划结束 ' + slot.end_time : '原定开始 ' + slot.start_time}</span>
          </div>
          <JudgeActions disabled={!!saving} saving={saving?.id === slot.id && saving.action !== 'defer' ? saving.action : undefined}
            onRule={state => void save(slot.id, state, () => rule(item, slot.date, state))}>
            <button className="btn btn--sm btn--text" type="button" disabled={!!saving} onClick={() => void save(slot.id, 'defer', async () => {
              const revert = await runAction(() => deferPlanCheck(slot.date, slot.id));
              await undoable('已留到结账确认 · ' + item.title, revert);
            })}>{saving?.id === slot.id && saving.action === 'defer' ? '保存中…' : '留到结账'}</button>
          </JudgeActions>
        </li>)}
      </ul>
    </Sheet>
  </>;
}
