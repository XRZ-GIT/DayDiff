import { useState } from 'react';
import { Plus } from 'lucide-react';
import { diffDays, isValidDate, localISODate } from '../core/date';
import { all } from '../db/db';
import { finishDeadlineTask, saveDeadlineTask } from '../db/task';
import type { TaskRow } from '../types';
import { Section } from './bits';
import { runAction, useLive } from './live';
import { toast, undoable } from './toast';
import { DescEdit, editDesc } from './JudgeCard';

type DeadlineTask = TaskRow & { due_date: string };

function deadlineLabel(remaining: number): string {
  if (remaining < 0) return '逾期 ' + Math.abs(remaining) + ' 天';
  if (remaining === 0) return '今天到期';
  if (remaining === 1) return '明天到期';
  return '剩 ' + remaining + ' 天';
}

// 单次计划的判定不等于多日目标已经完成，明确操作后才结束整个目标。
export function FinishGoal({ task, book, disabled, onFinished }: {
  task: TaskRow; book: string; disabled: boolean; onFinished: () => void;
}) {
  const [saving, setSaving] = useState(false);
  async function finish() {
    if (saving || disabled) return;
    setSaving(true);
    try {
      const result = await finishDeadlineTask(task.id, localISODate(), book);
      if (!result) { toast('截止事项已变化，请重新查看'); return; }
      await undoable('已完成整个截止事项 · ' + task.title, result.revert, 'goal');
      onFinished();
    } catch { toast('没能保存，请再试一次'); }
    finally { setSaving(false); }
  }
  return <button className="btn btn--sm btn--quiet" type="button" disabled={saving || disabled} onClick={finish}>
    {saving ? '保存中…' : '完成整个截止事项'}
  </button>;
}

interface Props {
  planned: ReadonlySet<string>;
  calendarDate: string;
  ledgerDate: string;
  onCreate: () => void;
  onPlan?: (task: TaskRow) => Promise<void>;
}

export function DeadlineTasks({ planned, calendarDate, ledgerDate, onCreate, onPlan }: Props) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { data: tasks, error } = useLive(async () => (await all('task')).filter((task): task is DeadlineTask =>
    !!task.deadline_tracked && task.state !== 'dropped' && !!task.due_date && isValidDate(task.due_date)), [], []);
  const pending = tasks.filter(task => !task.deadline_completed_on)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.created_at.localeCompare(b.created_at));
  const visible = pending.filter(task => !planned.has(task.id));
  const preview = visible.filter((t, i) => i < 3 || t.due_date <= calendarDate);
  const more = pending.length - preview.length;
  const completed = tasks.filter(task => !!task.deadline_completed_on)
    .sort((a, b) => b.deadline_completed_on!.localeCompare(a.deadline_completed_on!));
  async function act(id: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(id);
    try {
      await action();
    } catch {
      toast('这次没保存成功，请再试一次');
    } finally {
      setBusy(null);
    }
  }

  function complete(task: DeadlineTask, date: string | null) {
    return act(task.id, async () => {
      const change = await finishDeadlineTask(task.id, date, ledgerDate);
      if (change && date) {
        setEditing(null);
        setHistoryOpen(false);
        setLeaving(task.id);
        await new Promise(resolve => window.setTimeout(resolve, 220));
        setLeaving(null);
      }
      if (change) await undoable(date ? '已完成「' + task.title + '」' : '已恢复待完成', change.revert, date ? 'goal' : undefined);
    });
  }

  return <Section title="截止事项" right={
    <button className="btn btn--sm btn--text" type="button" onClick={onCreate}><Plus size={14} aria-hidden="true" />记截止事项</button>
  }>
    {error && <p role="status" className="meta">暂时没能读取截止事项。</p>}
    {(showAll || preview.length > 0) && <ul className="deadline-list">
      {(showAll ? pending : preview).map(task => {
        const remaining = diffDays(calendarDate, task.due_date);
        const expanded = editing === task.id;
        return <li key={task.id} className="card deadline-row" data-leaving={leaving === task.id || undefined}>
          <div className="deadline-row__main">
            <span className="deadline-count num" data-tone={remaining <= 2 ? 'urgent' : undefined}>
              <span className="visually-hidden">{deadlineLabel(remaining)}</span>
              <strong aria-hidden="true">{remaining === 0 ? '今' : Math.abs(remaining)}</strong>
              <span aria-hidden="true">{remaining < 0 ? '天逾期' : remaining === 0 ? '到期' : '天后'}</span>
            </span>
            <button className="deadline-row__title deadline-row__edit" type="button" aria-expanded={expanded}
              aria-label={'编辑或排期：' + task.title + '，截止日期 ' + task.due_date} onClick={() => setEditing(expanded ? null : task.id)}>
              <strong className="task-title">{task.title}</strong>
              <span className="meta">
                <time dateTime={task.due_date}>{task.due_date.slice(5)}</time> · {expanded ? '收起' : planned.has(task.id) ? '已排进今天 · 编辑' : '编辑或排期'}
              </span>
            </button>
            <button className="btn btn--sm deadline-row__complete" type="button" disabled={!!busy}
              onClick={() => void complete(task, calendarDate)}>{leaving === task.id ? '✓ 已完成' : busy === task.id ? '保存中…' : '标记完成'}</button>
          </div>
          {expanded && <div className="deadline-row__controls row wrap gap8">
              <DeadlineDate task={task} busy={busy === task.id} save={next => act(task.id, async () => {
                const change = await runAction(() => saveDeadlineTask({ id: task.id }, next));
                if (change) await undoable('截止日改为 ' + next, change.revert);
              })} />
              <DescEdit value={task.title} onSave={title => editDesc({ task_id: task.id }, title)} />
              <a className="btn btn--sm" href={'#/tasks?id='+encodeURIComponent(task.id)}>{task.hold ? '查看等待与进展' : '详情与提醒'}</a>
              {onPlan && !task.hold && !planned.has(task.id) && <button className="btn btn--sm" type="button" disabled={busy === task.id}
                onClick={() => void act(task.id, () => onPlan(task))}>排进今天</button>}
          </div>}
        </li>;
      })}
    </ul>}
    {more > 0 && <button className="btn btn--sm btn--quiet" type="button" onClick={() => setShowAll(value => !value)}>
      {showAll ? '收起' : '查看其余 ' + more + ' 件' + (visible.length < pending.length ? '（含已排进今天）' : '')}
    </button>}
    {completed.length > 0 && <details className="deadline-history" open={historyOpen} onToggle={e => setHistoryOpen(e.currentTarget.open)}>
      <summary className="meta">完成历史 · {completed.length} 件</summary>
      {historyOpen && <ul className="list">{completed.map(task => <li key={task.id} className="row spread wrap">
        <span className="col grow">
          <span className="task-title">{task.title}</span>
          <span className="meta num">{task.deadline_completed_on} 完成
            {task.deadline_completed_on! > task.due_date ? ' · 逾期完成' : task.deadline_completed_on! < task.due_date ? ' · 提前完成' : ' · 按时完成'}</span>
        </span>
        <button className="btn btn--sm btn--quiet" type="button" disabled={busy === task.id}
          onClick={() => void complete(task, null)}>恢复待完成</button>
      </li>)}</ul>}
    </details>}
  </Section>;
}

function DeadlineDate({ task, save, busy }: { task: DeadlineTask; save: (date: string) => Promise<void>; busy: boolean }) {
  const [value, setValue] = useState<string | null>(null);
  const date = value ?? task.due_date;
  return <form className="row wrap gap8" onSubmit={async event => {
    event.preventDefault();
    if (isValidDate(date)) {
      await save(date);
      setValue(null);
    }
  }}>
    <label className="field field--sm">
      <span className="field__label">截止日期</span>
      <input className="input num" type="date" required value={date} disabled={busy} onChange={event => setValue(event.target.value)} />
    </label>
    <button className="btn btn--sm" type="submit" disabled={busy || date === task.due_date || !isValidDate(date)}>保存日期</button>
  </form>;
}
