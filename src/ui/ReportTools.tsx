import { useMemo, useState } from 'react';
import { addDays, addMonths, formatDuration, isValidDate } from '../core/date';
import { normalize, titleSimilar } from '../core/normalize';
import { windowFor } from '../db/insight';
import { MODEL_TASK_LIMIT, suggestActivityGroup, suggestReportQuery, draftReport, type ReportIntent } from '../db/llm';
import { windowItems } from '../db/report';
import { DONE_RESULTS, GROUP_LIMIT, saveActivityGroup, type ActivityGroup, type ActivityRow } from '../db/reportActivity';
import { reportRowKey, type ReportGoal } from '../db/reportFocus';
import { bucketLabel } from './TimeAxis';
import { runAction, useLive } from './live';
import { useModelSuggestion } from './modelSuggestion';
import { toast, undoable } from './toast';

export const ledgerLink = (date: string, item?: string | null) =>
  '#/reconcile?' + new URLSearchParams({ d: date, ...(item ? { item } : {}) }).toString();

export function ReportRecords({ rows, group }: { rows: readonly ActivityRow[]; group?: (title: string) => void }) {
  const [limit, setLimit] = useState(24);
  if (!rows.length) return <p className="meta">这段没有符合条件的记录。</p>;
  return <>
    <ul className="list">
      {rows.slice(0, limit).map((row, index) => (
        <li className="report-entry" key={row.plan_slot_id ?? row.log_ids[0] ?? row.date + index}>
          <span className="task-title">{row.title}</span>
          <span className="meta num">{row.date} · {bucketLabel(row.bucket)}{row.shifted_to && (row.bucket === 'shifted' ? '到 ' : ' · 顺延到 ') + row.shifted_to}
            {row.planned_min > 0 && ' · 计划 ' + formatDuration(row.planned_min)}
            {row.actual_min > 0 && ' · 实录 ' + formatDuration(row.actual_min)}</span>
          <div className="row wrap gap8">
            <a href={ledgerLink(row.date, row.plan_slot_id)}>查看这天的对账</a>
            {group && <button className="btn btn--sm btn--quiet" type="button" onClick={() => group(row.title)}>设置同类</button>}
          </div>
        </li>
      ))}
    </ul>
    {rows.length > limit && <button className="btn btn--sm" onClick={() => setLimit(value => value + 24)}>再看 24 条</button>}
  </>;
}

export function ReportGroupEditor({ title, names, titles, modelAvailable, separate, back }: {
  title: string; names: ReadonlyMap<string, string>; titles: readonly string[]; modelAvailable: boolean; separate: boolean; back: () => void;
}) {
  const [input, setInput] = useState(() => names.get(normalize(title)) ?? '');
  const [example, setExample] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const options = useMemo(() => {
    const all: { label: string; title?: string }[] = [...new Set(names.values())].map(label => ({ label }));
    all.push(...titles.filter(value => normalize(value) !== normalize(title) && !names.has(normalize(value)))
      .filter(value => value.trim().length <= GROUP_LIMIT).map(value => ({ label: value, title: value })));
    const unique = new Map(all.map(option => [normalize(option.label), option]));
    return [...unique.values()].map(option => ({ ...option, rank: titleSimilar(title.slice(0, 400), option.label).score }))
      .sort((a, b) => b.rank - a.rank).slice(0, MODEL_TASK_LIMIT);
  }, [title, names, titles]);
  const { reply, ask } = useModelSuggestion<number>(JSON.stringify([title, input, options]));
  const result = reply?.status === 'ready' ? options[reply.value] : null;
  async function save(keepSeparate = false) {
    if (saving) return;
    setSaving(true);
    try {
      const revert = await runAction(() => saveActivityGroup(!keepSeparate && example ? [title, example] : [title], input, keepSeparate));
      back();
      await undoable(keepSeparate ? '此名称已设为单独展示' : input.trim() ? '已保存同类归并' : '已恢复默认归类', revert);
    } catch {
      toast('这次没保存同类设置，请重试');
    } finally {
      setSaving(false);
    }
  }
  return <div className="col gap8">
    <p className="task-title">{title}</p>
    <label className="field">
      <span className="field__label">同类名称</span>
      <input className="input" value={input} maxLength={GROUP_LIMIT} placeholder="例如 客户沟通"
        onChange={event => { setExample(null); setInput(event.target.value); }} />
    </label>
    {[...new Set(names.values())].length > 0 && <label className="field">
      <span className="field__label">已有类别</span>
      <select className="input" value={[...names.values()].includes(input) ? input : ''} onChange={event => { setExample(null); setInput(event.target.value); }}>
        <option value="">选一个已有类别</option>
        {[...new Set(names.values())].sort().map(value => <option key={value}>{value}</option>)}
      </select>
    </label>}
    {modelAvailable && !!options.length && <>
      <p className="meta">点「建议同类」会发送当前标题和最多 {MODEL_TASK_LIMIT} 个候选名称。</p>
      <div className="row wrap gap8" aria-live="polite">
        {reply?.status !== 'ready' && <button className="btn btn--sm" type="button" disabled={reply?.status === 'loading'}
          onClick={() => void ask(() => suggestActivityGroup(title, options.map(option => option.label)))}>建议同类</button>}
        {reply?.status === 'loading' && <span className="meta">正在找同类建议…</span>}
        {reply?.status === 'empty' && <span className="meta">没有可用的同类建议。</span>}
        {result && <>
          <span className="meta">建议归到「{result.label}」</span>
          <button className="btn btn--sm" type="button" onClick={() => { setInput(result.label); setExample(result.title ?? null); }}>采用类别</button>
        </>}
      </div>
    </>}
    {example && <p className="meta">保存后，「{example}」也会归到这一类。</p>}
    <div className="row wrap gap8">
      <button className="btn btn--primary" type="button" disabled={saving} onClick={() => void save()}>保存归类</button>
      {!separate && <button className="btn btn--sm" type="button" disabled={saving} onClick={() => void save(true)}>单独展示</button>}
      <button className="btn btn--quiet" type="button" disabled={saving} onClick={back}>返回记录</button>
    </div>
    <p className="meta">{separate ? '此名称当前单独展示。清空名称并保存可恢复自动归组。' : '以后相同名称的记录会沿用这次设置。清空名称并保存可恢复自动归组。'}</p>
  </div>;
}

const STATUS_LABEL: Record<ReportIntent['status'], string> = {
  all: '全部', done: '做成', partial: '没做完', shifted: '顺延', 'repeated-shifts': '反复顺延', missed: '没做', dropped: '主动放弃', unknown: '待确认', unplanned: '计划外',
};

type Search = { from: string; to: string; keyword: string; status: ReportIntent['status'] };

function datesForIntent(range: ReportIntent['range'], from: string, to: string, book: string, monday: boolean) {
  if (range === 'selected') return { from, to };
  if (range === 'today' || range === 'yesterday') {
    const date = range === 'today' ? book : addDays(book, -1);
    return { from: date, to: date };
  }
  const scope = range.endsWith('week') ? 'week' : range.endsWith('month') ? 'month' : 'year';
  const ref = range.startsWith('this-') ? book : scope === 'week' ? addDays(book, -7) : addMonths(book, scope === 'month' ? -1 : -12);
  const window = windowFor(scope, ref, undefined, monday);
  return { from: window.start, to: window.end > book ? book : window.end };
}

function filterRecords(rows: ActivityRow[], { status, keyword }: Search, labels: ReadonlyMap<string, string[]>, groups: ReadonlyMap<string, string>) {
  const name = normalize(keyword);
  const shifted = new Map<string, number>();
  const keyOf = (row: ActivityRow) => row.task_id ?? normalize(row.title);
  if (status === 'repeated-shifts') for (const row of rows) {
    if (row.bucket !== 'shifted') continue;
    const key = keyOf(row);
    shifted.set(key, (shifted.get(key) ?? 0) + 1);
  }
  return rows.filter(row => (!name || normalize(row.title).includes(name) || groups.get(normalize(row.title))?.includes(name)
    || labels.get(reportRowKey(row))?.some(label => label.includes(name))) && (
    status === 'all' || (status === 'done' ? DONE_RESULTS.includes(row.bucket)
      : status === 'repeated-shifts' ? row.bucket === 'shifted' && (shifted.get(keyOf(row)) ?? 0) >= 2 : row.bucket === status)
  )).sort((a, b) => b.date.localeCompare(a.date));
}

export function ReportSearch({ from, to, book, monday, modelAvailable, goals, categories, groupNames }: {
  from: string; to: string; book: string; monday: boolean; modelAvailable: boolean; goals: readonly ReportGoal[];
  categories: readonly ActivityGroup[]; groupNames: ReadonlyMap<string, string>;
}) {
  const [form, setForm] = useState<Search>({ from, to, keyword: '', status: 'all' });
  const [applied, setApplied] = useState<Search | null>(null);
  const [question, setQuestion] = useState('');
  const [notice, setNotice] = useState('');
  const { reply, ask } = useModelSuggestion<ReportIntent>(question.trim());
  const labels = useMemo(() => {
    const found = new Map<string, string[]>();
    const goalNames = goals.map(goal => ({ names: [goal.title, ...(goal.sourceGoals ?? []).map(source => source.title)], rows: goal.rows }));
    for (const group of [...goalNames, ...categories.map(category => ({ names: [category.label], rows: category.rows }))]) {
      const names = group.names.map(normalize);
      for (const row of group.rows) {
        const key = reportRowKey(row);
        found.set(key, [...(found.get(key) ?? []), ...names]);
      }
    }
    return found;
  }, [goals, categories]);
  const groups = useMemo(() => new Map([...groupNames].map(([name, label]) => [name, normalize(label)])), [groupNames]);
  const { data, ready, error } = useLive(() => applied
    ? windowItems(applied.from, applied.to).then(rows => filterRecords(rows, applied, labels, groups))
    : Promise.resolve([]), [applied, labels, groups], []);
  function search(filters: Search) {
    if (!isValidDate(filters.from) || !isValidDate(filters.to) || filters.from > filters.to || filters.to > book) {
      setNotice('请选择有效的日期范围，结束日期不能晚于当前账本日。');
      return;
    }
    setNotice('');
    setForm(filters);
    setApplied(filters);
  }
  return <div className="col gap8">
    <form className="col gap8" onSubmit={event => { event.preventDefault(); search(form); }}>
      <label className="field"><span className="field__label">事项或本期目标、类别</span>
        <input className="input" type="search" value={form.keyword} onChange={event => setForm({ ...form, keyword: event.target.value })} />
      </label>
      <div className="report-filter-dates">
        <label className="field"><span className="field__label">从</span>
          <input className="input num" type="date" value={form.from} max={book} onChange={event => setForm({ ...form, from: event.target.value })} />
        </label>
        <label className="field"><span className="field__label">到</span>
          <input className="input num" type="date" value={form.to} max={book} onChange={event => setForm({ ...form, to: event.target.value })} />
        </label>
      </div>
      <label className="field"><span className="field__label">状态</span>
        <select className="input" value={form.status} onChange={event => setForm({ ...form, status: event.target.value as ReportIntent['status'] })}>
          {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <button className="btn btn--primary">查找记录</button>
    </form>
    {notice && <p className="meta warn-line" role="alert">{notice}</p>}
    {modelAvailable && <details>
      <summary>用一句话查</summary>
      <label className="field"><span className="field__label">想查什么？</span>
        <input className="input" value={question} maxLength={400} placeholder="例如 这个月哪几件事反复顺延？" onChange={event => setQuestion(event.target.value)} />
      </label>
      <p className="meta">只发送这句话来识别日期和状态，记录在本机查找。</p>
      <div className="row wrap gap8" aria-live="polite">
        <button className="btn btn--sm" type="button" disabled={!question.trim() || reply?.status === 'loading'}
          onClick={() => void ask(() => suggestReportQuery(question))}>识别查询条件</button>
        {reply?.status === 'loading' && <span className="meta">正在识别…</span>}
        {reply?.status === 'empty' && <span className="meta">没有识别到可用条件，可以直接用上面的筛选。</span>}
        {reply?.status === 'ready' && (() => {
          const dates = datesForIntent(reply.value.range, from, to, book, monday);
          return <>
            <span className="meta">{dates.from} 至 {dates.to} · {STATUS_LABEL[reply.value.status]}</span>
            <button className="btn btn--sm" type="button" onClick={() => search({ ...dates, keyword: form.keyword, status: reply.value.status })}>按此查找</button>
          </>;
        })()}
      </div>
    </details>}
    {applied && (error ? <p className="meta" role="alert">这次没查到结果，请重试。</p> : !ready ? <p className="meta">正在查找…</p> : <>
      <p className="meta" role="status">{applied.from} 至 {applied.to} · 找到 {data.length} 条已结账记录</p>
      <ReportRecords key={JSON.stringify(applied)} rows={data} />
    </>)}
  </div>;
}

export interface DraftFact { id: string; text: string }

export function ReportDraft({ facts }: { facts: readonly DraftFact[] }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [next, setNext] = useState('');
  const [edited, setEdited] = useState<{ key: string; text: string } | null>(null);
  const selected = facts.filter(fact => chosen.includes(fact.id));
  const key = JSON.stringify([selected, next]);
  const { reply, ask } = useModelSuggestion<string>(key);
  const text = edited?.key === key ? edited.text : reply?.status === 'ready' ? reply.value : '';
  return <div className="col gap8">
    <p className="meta">选择最多 {MODEL_TASK_LIMIT} 条内容。点「生成周报草稿」后，只发送选中的内容和下方填写的下一步。</p>
    <ul className="list">{facts.map(fact => <li key={fact.id}><label className="row gap8">
      <input type="checkbox" checked={chosen.includes(fact.id)} disabled={!chosen.includes(fact.id) && chosen.length >= MODEL_TASK_LIMIT}
        onChange={event => setChosen(list => event.target.checked ? [...list, fact.id] : list.filter(id => id !== fact.id))} />
      <span className="task-title">{fact.text}</span>
    </label></li>)}</ul>
    <label className="field"><span className="field__label">想写进去的下一步（可选）</span>
      <input className="input" value={next} maxLength={400} onChange={event => setNext(event.target.value)} />
    </label>
    <div className="row wrap gap8" aria-live="polite">
      <button type="button" className="btn btn--primary" disabled={!selected.length || reply?.status === 'loading'} onClick={() => {
        setEdited(null);
        void ask(() => draftReport(selected.map(fact => fact.text), next));
      }}>生成周报草稿</button>
      {reply?.status === 'loading' && <span className="meta">正在生成草稿…</span>}
      {reply?.status === 'empty' && <span className="meta">这次没有得到可用草稿，可以重试。</span>}
    </div>
    {reply?.status === 'ready' && <>
      <label className="field"><span className="field__label">周报草稿</span>
        <textarea className="input" rows={7} value={text} onChange={event => setEdited({ key, text: event.target.value })} />
      </label>
      <button className="btn btn--sm" type="button" disabled={!text.trim()} onClick={async () => {
        try { await navigator.clipboard.writeText(text); toast('已复制周报草稿'); }
        catch { toast('没能复制，可以选中文字后手动复制'); }
      }}>复制草稿</button>
    </>}
  </div>;
}
