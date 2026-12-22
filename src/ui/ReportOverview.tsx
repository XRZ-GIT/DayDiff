import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { addDays } from '../core/date';
import { normalize } from '../core/normalize';
import type { Scope } from '../types';
import { riskReason, type ReportGoal, type ReportRisk } from '../db/reportFocus';
import { DONE_RESULTS, type ActivityGroup, type ActivityRow, type ReviewChoice } from '../db/reportActivity';
import { ledgerLink } from './ReportTools';

export function reviewDraftDate(scope: Scope, end: string, book: string): string {
  return addDays(scope === 'week' && end >= book ? end : book, 1);
}

export function riskLink(risk: Pick<ReportRisk, 'date' | 'slotId'>, book: string, bookSettled: boolean): string {
  return risk.date > book || (risk.date === book && !bookSettled)
    ? '#/today?' + new URLSearchParams({ d: risk.date, plan: risk.slotId }).toString()
    : ledgerLink(risk.date, risk.slotId);
}

export function reviewLink(choice: ReviewChoice, date: string, book: string, bookSettled: boolean, risks: readonly ReportRisk[]) {
  const { existing } = choice;
  if (existing) {
    const active = risks.find(risk => risk.id === existing.taskId);
    return { href: riskLink(active ?? existing, book, bookSettled), label: '打开原事项' };
  }
  const { draft } = choice;
  const href = '#/today?' + new URLSearchParams({ pick: '1', d: date, draft: draft.title,
    ...(draft.minutes ? { minutes: String(draft.minutes) } : {}),
  }).toString();
  return { href, label: '排到 ' + date.slice(5).replace('-', '/') };
}

export function ReportOverview({ coverage, achievement, book, bookSettled, settled, days, goal, unknownCount, risks, next, nextDate,
  nextWeek, needsUpdate, onProgress, onUnknown, onRisks, onRiskEvidence, onEvidence }: {
  coverage: { pending: number; recorded: number; blank: number; archived: number; states: Map<string, string> }; achievement?: string;
  book: string; bookSettled: boolean; settled: number; days: number; goal?: ReportGoal; unknownCount: number;
  risks: readonly ReportRisk[]; next?: ReviewChoice; nextDate: string; nextWeek: boolean; needsUpdate: boolean;
  onProgress: () => void; onUnknown: () => void; onRisks: () => void; onRiskEvidence: () => void; onEvidence: () => void;
}) {
  const top = risks[0];
  const risk = top && <div className="report-focus-card report-focus-card--warning">
    <h2><span className="chip chip-sm report-focus-tag">{top.due ? '优先处理' : '什么卡住了'}</span></h2>
    <p className="report-focus-title report-brief" title={top.title}>{top.title}</p>
    <p className="meta report-brief">{riskReason(top, book)}</p>
    <div className="row wrap gap8 report-focus-actions">
      <a className="btn btn--sm btn--primary" href={riskLink(top, book, bookSettled)} aria-label={'处理「' + top.title + '」'}>处理事项</a>
      {risks.length > 1 ? <button className="btn btn--sm btn--text" type="button" onClick={onRisks}>另有 {risks.length - 1} 件</button>
        : top.rows.length > 0 && <button className="btn btn--sm btn--text" type="button" onClick={onRiskEvidence}>查看依据</button>}
    </div>
  </div>;
  const action = next && reviewLink(next, nextDate, book, bookSettled, risks);
  const filled = days > 0 ? Math.min(settled, days) / days * 100 : 0;
  return <section className="report-overview" aria-label="报告概览">
    {top?.due && risk}
    <div className="report-focus-card report-focus-card--progress">
      <div className="report-focus-heading">
        <h2>做成了什么</h2>
        {goal && <button className="report-goal-count num" type="button" onClick={onProgress}
          aria-label={'查看' + goal.title + '做成的 ' + goal.done + ' 件事'}>
          做成 {goal.done} 件 <ArrowRight size={14} aria-hidden="true" />
        </button>}
      </div>
      <p className="report-focus-title">{goal?.title ?? achievement ?? (needsUpdate ? '报告有新记录待更新' : settled ? '本期暂无已结账的成果' : '结账后可看到做成的事项')}</p>
      {days > 0 && <div className="report-coverage-bar" aria-hidden="true">
        <span><i style={{ inlineSize: filled + '%' }} /></span>
      </div>}
      <div className="row wrap gap8 report-coverage">
        <span className="meta num">{days === 1 ? [...coverage.states.values()][0] :
          <>有记录 {coverage.recorded} 天 · 已结账 {settled}/{days} 天 · 未记录 {coverage.blank} 天{coverage.pending > 0 && ' · 待结账 ' + coverage.pending + ' 天'}{coverage.archived > 0 && ' · 已归档 ' + coverage.archived + ' 天'}</>}</span>
        {unknownCount > 0 && <button className="report-text-button meta" type="button" onClick={onUnknown}>另有 {unknownCount} 件待确认</button>}
      </div>
    </div>
    {!top?.due && risk}
    {next && action && <div className="report-focus-card report-focus-card--next">
      <h2>{nextWeek && !next.existing ? '下周改一件事' : '下一步'}</h2>
      <p className="report-focus-title report-brief" title={next.actionText}>{next.actionText}</p>
      <div className="row wrap gap8 report-focus-actions">
        <a className="btn btn--sm btn--primary" href={action.href}>{action.label}</a>
        <button className="btn btn--text btn--sm" type="button" onClick={onEvidence}>查看依据</button>
      </div>
    </div>}
  </section>;
}

type GoalMatch = { goal: ReportGoal; rows: ActivityRow[] };

export function filterReportGoals(goals: readonly ReportGoal[], categories: readonly ActivityGroup[], keyword: string, status: string): GoalMatch[] {
  const find = normalize(keyword);
  const categoryOf = new Map(categories.flatMap(group => group.rows.map(row => [row, normalize(group.label)] as const)));
  return goals.flatMap(goal => {
    const matchesGoal = normalize(goal.title).includes(find) || goal.sourceGoals?.some(source => normalize(source.title).includes(find));
    const rows = goal.rows.filter(row => (status === 'all' || (status === 'done' ? DONE_RESULTS.includes(row.bucket) : row.bucket === status))
      && (matchesGoal || categoryOf.get(row)?.includes(find) || normalize(row.title).includes(find)));
    return rows.length ? [{ goal, rows }] : [];
  });
}

export function ReportGoalIndex({ categories, goals, goalRisks, onRows }: {
  categories: readonly ActivityGroup[]; goals: readonly ReportGoal[]; goalRisks: ReadonlyMap<string, ReportRisk[]>;
  onRows: (title: string, rows: ActivityRow[]) => void;
}) {
  const [mode, setMode] = useState<'goals' | 'categories'>('goals');
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState('all');
  const [limit, setLimit] = useState(3);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  if (!goals.length) return <p className="meta">结账后可按目标或类别查看记录。</p>;
  const matchedGoals = filterReportGoals(goals, categories, keyword, status);
  const matchedRows = new Set(matchedGoals.flatMap(match => match.rows));
  const matchedCategories = categories.flatMap(group => {
    const rows = group.rows.filter(row => matchedRows.has(row));
    return rows.length ? [{ label: group.label, rows }] : [];
  });
  const categoryOf = new Map(categories.flatMap(group => group.rows.map(row => [row, group.label] as const)));
  const total = mode === 'goals' ? matchedGoals.length : matchedCategories.length;
  return <>
    <div className="seg report-index-mode" role="group" aria-label="明细查看方式">
      <button type="button" aria-pressed={mode === 'goals'} onClick={() => { setMode('goals'); setLimit(3); }}>按目标</button>
      <button type="button" aria-pressed={mode === 'categories'} onClick={() => { setMode('categories'); setLimit(3); }}>按类别</button>
    </div>
    <div className="report-filter-dates">
      <label className="field"><span className="field__label">目标、类别或事项</span>
        <input className="input" type="search" value={keyword} onChange={event => { setKeyword(event.target.value); setLimit(3); }} />
      </label>
      <label className="field"><span className="field__label">状态</span>
        <select className="input" value={status} onChange={event => { setStatus(event.target.value); setLimit(3); }}>
          <option value="all">全部</option><option value="done">做成</option><option value="partial">没做完</option><option value="missed">没做</option>
          <option value="shifted">顺延</option><option value="unknown">待确认</option><option value="unplanned">计划外</option>
          <option value="dropped">不做了</option><option value="excluded">这次不算</option>
        </select>
      </label>
    </div>
    <ul className="list report-index" key={mode}>
      {mode === 'goals' ? matchedGoals.slice(0, limit).map(({ goal, rows }) => {
        const found = new Map<string, ActivityRow[]>();
        for (const row of rows) {
          const label = categoryOf.get(row) ?? '待归类';
          const part = found.get(label) ?? [];
          part.push(row);
          found.set(label, part);
        }
        const related = goalRisks.get(goal.id) ?? [];
        const urgent = related.filter(risk => risk.due).length;
        const done = rows.filter(row => DONE_RESULTS.includes(row.bucket)).length;
        const sources = (goal.sourceGoals ?? [goal]).map(source => source.id);
        const open = sources.some(id => expanded.has(id));
        return <li key={goal.id}>
          <details className="report-subsection" open={open}>
            <summary className="report-goal-summary" onClick={event => {
              event.preventDefault();
              setExpanded(current => {
                const next = new Set(current);
                for (const id of sources) open ? next.delete(id) : next.add(id);
                return next;
              });
            }}>
              <span>{goal.title}</span>
              <span className="meta num">{done ? '做成 ' + done + ' 件' : rows.length + ' 条记录'}
                {urgent ? ' · ' + urgent + ' 件临期或过期' : related.length ? ' · ' + related.length + ' 件待跟进' : ''}
                {found.size > 1 && ' · 跨 ' + found.size + ' 类'}</span>
            </summary>
            <button className="btn btn--sm" type="button" onClick={() => onRows(goal.title, rows)}>查看本目标 {rows.length} 条记录</button>
            {found.size === 1 && <p className="meta">类别 · {found.keys().next().value}</p>}
            {found.size > 1 && <ul className="list report-goal-categories">{[...found].sort((a, b) => b[1].length - a[1].length).map(([label, part]) => <li key={label}>
              <button className="report-row" type="button" onClick={() => onRows(goal.title + ' · ' + label, part)}>
                <span>{label}</span><span className="meta num">{part.length} 条</span>
              </button>
            </li>)}</ul>}
          </details>
        </li>;
      }) : matchedCategories.slice(0, limit).map(group => <li key={group.label}>
        <button className="report-row" type="button" onClick={() => onRows(group.label, group.rows)}>
          <span className="task-title">{group.label}</span>
          <span className="meta num">{group.rows.length} 条记录</span>
        </button>
      </li>)}
    </ul>
    {!total && <p className="meta" role="status">没有符合条件的记录。</p>}
    {total > limit && <button className="btn btn--sm" type="button" onClick={() => setLimit(value => value + 9)}>
      再看 {Math.min(total - limit, 9)} {mode === 'goals' ? '个目标' : '类'}
    </button>}
  </>;
}
