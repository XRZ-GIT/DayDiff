import { useState, type ReactNode } from 'react';
import { ChevronLeft, Plus, Shield } from 'lucide-react';
import {
  constraintHistory, constraintOverview, constraintPeriod, createConstraint, endConstraint,
  recordConstraintEvent, removeConstraintEvent, renameConstraint,
} from '../db/constraint';
import { todayLedger } from '../db/day';
import { EmptyState, LoadError, Section, Skeleton } from './bits';
import { invalidate, useDayBook, useLive } from './live';
import { Sheet } from './sheet';
import { toast, undoable } from './toast';

const MANAGE = '#/routine?constraints=1';
const PAGE_SIZE = 20;
type Rule = Awaited<ReturnType<typeof constraintOverview>>[number];

async function changeConstraint(action: () => Promise<(() => Promise<void>) | null>, message: string) {
  try {
    const revert = await action();
    if (revert) {
      await undoable(message, revert);
      return true;
    }
    invalidate();
    toast('记录已更新，请查看当前状态');
  } catch {
    toast('保存失败，请再试一次');
  }
  return false;
}

function ConstraintLine({ title, detail, action }: { title: string; detail?: string; action: ReactNode }) {
  return <li className="constraint-line">
    <div className="col gap0 grow">
      <strong className="task-title">{title}</strong>
      {detail && <span className="meta num">{detail}</span>}
    </div>
    {action}
  </li>;
}

function RecordButton({ rule }: { rule: Rule }) {
  const [busy, setBusy] = useState(false);
  return <button className="btn btn--sm" type="button" aria-label={'为「' + rule.title + '」记一次'} disabled={busy}
    onClick={async () => {
      setBusy(true);
      try { await changeConstraint(() => recordConstraintEvent(rule.id), '已记录一次 · ' + rule.title); }
      finally { setBusy(false); }
    }}>
    <Plus size={14} aria-hidden="true" />记一次
  </button>;
}

function ReadError() {
  return <div className="row wrap gap8" role="alert">
    <span className="meta">未能读取长期约束</span>
    <button className="btn btn--sm" type="button" onClick={invalidate}>重试</button>
  </div>;
}

export function TodayConstraints({ date }: { date: string }) {
  const { data, error } = useLive(() => constraintOverview(date, false), [date], []);
  const [expanded, setExpanded] = useState(false);
  if (error) return <ReadError />;
  if (!data.length) return null;
  return <details className="queue-history">
    <summary>长期约束 · {data.length} 项　今日记录 {data.reduce((sum, r) => sum + r.today, 0)} 次</summary>
    <Section title="长期约束" icon={Shield} right={<a className="btn btn--sm btn--text" href={MANAGE}>管理约束</a>}>
    <div className="card constraint-card">
      <ul>
        {data.slice(0, expanded ? data.length : 3).map(rule => <ConstraintLine key={rule.id} title={rule.title}
          detail={'本日 ' + rule.today + ' 次 · 累计 ' + rule.total + ' 次'} action={<RecordButton rule={rule} />} />)}
      </ul>
      {data.length > 3 && <button className="btn btn--sm btn--text" type="button" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '再看 ' + (data.length - 3) + ' 条'}</button>}
    </div>
  </Section></details>;
}

export function ReportConstraints({ from, to }: { from: string; to: string }) {
  const { data, error } = useLive(() => constraintPeriod(from, to), [from, to], []);
  const [limit, setLimit] = useState(5);
  if (error) return <ReadError />;
  if (!data.length) return null;
  const count = data.reduce((sum, row) => sum + row.count, 0);
  return <details className="card report-details">
    <summary>长期约束 · 本期记录 <span className="num">{count}</span> 次</summary>
    <p className="meta">只统计主动记录的次数。空白日不判断是否达标。</p>
    <ul>{data.slice(0, limit).map(row => <ConstraintLine key={row.id} title={row.title}
      action={<span className="meta num">记录 {row.count} 次</span>} />)}</ul>
    {data.length > limit && <button className="btn btn--sm btn--text" type="button" onClick={() => setLimit(limit + 10)}>查看更多</button>}
  </details>;
}

export function ConstraintsPage() {
  const date = useDayBook(todayLedger);
  const { data, ready, error } = useLive(() => constraintOverview(date, true), [date], []);
  const [selected, setSelected] = useState<string | null>(null);
  const active = data.filter(rule => !rule.ended_at);
  const ended = data.filter(rule => rule.ended_at);
  const selectedRule = data.find(rule => rule.id === selected);
  const close = () => setSelected(null);

  function line(rule: Rule) {
    return <ConstraintLine key={rule.id} title={rule.title}
      detail={(rule.end_date ? rule.end_date + ' 结束 · ' : '') + '累计 ' + rule.total + ' 次'}
      action={<>
        {!rule.ended_at && <RecordButton rule={rule} />}
        <button className="btn btn--sm btn--text" type="button" aria-label={'查看「' + rule.title + '」详情'}
          onClick={() => setSelected(rule.id)}>详情</button>
      </>} />;
  }

  return <div className="page">
    <a className="btn btn--sm btn--text constraint-back" href="#/routine"><ChevronLeft size={16} aria-hidden="true" />日常</a>
    <header className="page__head">
      <h1 className="page-title">长期约束</h1>
      <button className="btn btn--primary" type="button" onClick={() => setSelected('new')}>
        <Plus size={16} aria-hidden="true" />新增约束
      </button>
    </header>
    {error ? <LoadError retry={invalidate} /> : !ready ? <Skeleton rows={2} /> : <>
      {active.length ? <Section title="进行中"><ul className="card constraint-card">{active.map(line)}</ul></Section>
        : <EmptyState title="没有进行中的约束" hint="例如添加「不喝可乐」，每喝一次就记一次。" icon={Shield} />}
      {ended.length > 0 && <details className="card report-details">
        <summary>已结束 · {ended.length} 条</summary>
        <ul>{ended.map(line)}</ul>
      </details>}
    </>}
    {selected === 'new' && <ConstraintEditor close={close} />}
    {selectedRule && <ConstraintEditor key={selectedRule.id} rule={selectedRule} close={close} />}
  </div>;
}

function ConstraintEditor({ rule, close }: { rule?: Rule; close: () => void }) {
  const [title, setTitle] = useState(rule?.title ?? '');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [busy, setBusy] = useState(false);
  const id = rule?.id;
  const { data: history, ready, error } = useLive(() => id ? constraintHistory(id, limit + 1) : Promise.resolve([]), [id, limit], []);

  async function submit(action: () => Promise<(() => Promise<void>) | null>, message: string, after?: () => void) {
    if (busy) return;
    setBusy(true);
    try { if (await changeConstraint(action, message)) after?.(); }
    finally { setBusy(false); }
  }

  return <Sheet open title={rule ? '约束详情' : '新增长期约束'} onClose={close}>
    <form className="col gap8" onSubmit={event => {
      event.preventDefault();
      if (!title.trim() || title.trim() === rule?.title) return;
      void submit(rule ? () => renameConstraint(rule.id, title) : async () => (await createConstraint(title))?.revert ?? null,
        rule ? '已修改约束名称' : '已新增长期约束', close);
    }}>
      <label className="field">
        <span className="field__label">约束名称</span>
        <input className="input" value={title} onChange={event => setTitle(event.target.value)} placeholder="例如，不喝可乐" required />
      </label>
      <div className="row wrap gap8">
        <button className={'btn' + (rule ? ' btn--sm' : ' btn--primary')} type="submit"
          disabled={busy || !title.trim() || title.trim() === rule?.title}>{rule ? '保存名称' : '添加约束'}</button>
        {rule && !rule.ended_at && <button className="btn btn--sm btn--text" type="button" disabled={busy}
          onClick={() => void submit(() => endConstraint(rule.id), '已结束约束，记录已保留', close)}>结束约束</button>}
      </div>
    </form>
    {rule && <Section title="记录历史" right={<span className="meta num">累计 {rule.total} 次</span>}>
      <p className="meta">开始于 {rule.start_date}{rule.end_date && ' · 结束于 ' + rule.end_date}</p>
      {error ? <ReadError /> : !ready ? <Skeleton rows={1} /> : history.length ? <ul>
        {history.slice(0, limit).map(event => <ConstraintLine key={event.id}
          title={new Date(event.occurred_at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false })}
          detail={'账本日 ' + event.date}
          action={<button className="btn btn--sm btn--text" type="button" disabled={busy}
            onClick={() => void submit(() => removeConstraintEvent(event.id), '已移除这次记录', close)}>移除</button>} />)}
      </ul> : <p className="meta">还没有记录。</p>}
      {history.length > limit && <button className="btn btn--sm" type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>查看更多记录</button>}
    </Section>}
  </Sheet>;
}
