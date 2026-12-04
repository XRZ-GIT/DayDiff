import { useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { diffDays, isValidDate } from '../core/date';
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

interface Props {
  calendarDate: string;
  ledgerDate: string;
  onCreate: () => void;
  onPlan?: (task: TaskRow) => Promise<void>;
}

export function DeadlineTasks({ calendarDate, ledgerDate, onCreate, onPlan }: Props) {
  const [showAll, setShowAll] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { data: tasks, ready, error } = useLive(async () => (await all('task')).filter((task): task is DeadlineTask =>
    !!task.deadline_tracked && task.state !== 'dropped' && !!task.due_date && isValidDate(task.due_date)), [], []);
  const pending = tasks.filter(task => !task.deadline_completed_on)
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.created_at.localeCompare(b.created_at));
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
      const change = await runAction(() => finishDeadlineTask(task.id, date, ledgerDate));
      if (change) await undoable(date ? '已完成「' + task.title + '」' : '已恢复待完成', change.revert);
    });
  }

  return <Section title="截止事项" right={
    <button className="btn btn--sm btn--text" type="button" onClick={onCreate}><Plus size={14} aria-hidden="true" />记截止事项</button>
  }>
    {error && <p role="status" className="meta">暂时没能读取截止事项。</p>}
    {ready && !pending.length && !completed.length && <p className="meta">几天内完成，或某天前要办的事，记在这里。</p>}
    {pending.length > 0 && <ul className="deadline-list">
      {(showAll ? pending : pending.slice(0, 3)).map(task => {
        const remaining = diffDays(calendarDate, task.due_date);
        const expanded = editing === task.id;
        return <li key={task.id} className="card deadline-row">
          <div className="deadline-row__main">
            <span className="deadline-count num" data-tone={remaining <= 2 ? 'urgent' : undefined}>
              <span className="visually-hidden">{deadlineLabel(remaining)}</span>
              <strong aria-hidden="true">{remaining === 0 ? '今' : Math.abs(remaining)}</strong>
              <span aria-hidden="true">{remaining < 0 ? '天逾期' : remaining === 0 ? '到期' : '天后'}</span>
            </span>
            <div className="deadline-row__title">
              <strong className="task-title">{task.title}</strong>
              <button className="deadline-row__edit meta" type="button" aria-expanded={expanded}
                aria-label={'编辑或排期，截止日期 ' + task.due_date} onClick={() => setEditing(expanded ? null : task.id)}>
                <time dateTime={task.due_date}>{task.due_date.slice(5)}</time> · {expanded ? '收起' : '编辑或排期'}
              </button>
            </div>
            <button className="btn btn--sm btn--done deadline-row__complete" type="button" disabled={busy === task.id}
              onClick={() => void complete(task, calendarDate)}><Check size={14} aria-hidden="true" />完成</button>
          </div>
          {expanded && <div className="deadline-row__controls row wrap gap8">
              <DeadlineDate task={task} busy={busy === task.id} save={next => act(task.id, async () => {
                const change = await runAction(() => saveDeadlineTask({ id: task.id }, next));
                if (change) await undoable('截止日改为 ' + next, change.revert);
              })} />
              <DescEdit value={task.title} onSave={title => editDesc({ task_id: task.id }, title)} />
              {onPlan && <button className="btn btn--sm" type="button" disabled={busy === task.id}
                onClick={() => void act(task.id, () => onPlan(task))}>排进今天</button>}
          </div>}
        </li>;
      })}
    </ul>}
    {pending.length > 3 && <button className="btn btn--sm btn--quiet" type="button" onClick={() => setShowAll(value => !value)}>
      {showAll ? '收起' : '查看其余 ' + (pending.length - 3) + ' 件'}
    </button>}
    {completed.length > 0 && <details className="card">
      <summary>已完成 {completed.length} 件</summary>
      <ul className="list">{completed.map(task => <li key={task.id} className="row spread wrap">
        <span className="col grow">
          <span className="task-title">{task.title}</span>
          <span className="meta num">{task.deadline_completed_on} 完成
            {task.deadline_completed_on! > task.due_date ? ' · 超过截止日' : ' · 按时'}</span>
        </span>
        <button className="btn btn--sm btn--quiet" type="button" disabled={busy === task.id}
          onClick={() => void complete(task, null)}>恢复待完成</button>
      </li>)}</ul>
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
