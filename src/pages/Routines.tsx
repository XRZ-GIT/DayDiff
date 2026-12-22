import { lazy, Suspense, useEffect, useState } from 'react';
import { BookOpen, BriefcaseBusiness, CalendarDays, Clock, Dumbbell, EllipsisVertical, FileDown, Footprints, GraduationCap, Layers, Plus, Users } from 'lucide-react';
import type { RoutineContext, RoutineInstance, RoutineRow } from '../types';
import { all, put, settingGet } from '../db/db';
import { addDays, dayLabel, diffDays, isValidDate, parseHM, toHM, todayISO, weekdayOf, weekStart } from '../core/date';
import { TEMPLATES } from '../core/templates';
import { archiveRoutine, parseRoutineNL, retireTemplate, saveRoutine } from '../db/routine';
import { isSingleDayRoutine, parseRrule } from '../core/routine';
import { ImportPreview } from '../ui/ImportPreview';
import { TemplatePicker } from '../ui/TemplatePicker';
import { Sheet } from '../ui/sheet';
import { EmptyState, LoadError, Section, Skeleton } from '../ui/bits';
import { invalidate, runAction, useDayBook, useLive } from '../ui/live';
import { toast, undoable } from '../ui/toast';
import { RoutineForm, catLabel, nextRoutine, routinePattern } from '../ui/RoutineForm';
import { replaceRouteQuery, routeQuery, useHash } from '../ui/route';

const ROUTINE_ICONS = {
  class: GraduationCap, shift: Clock, meeting: BookOpen, habit: Dumbbell,
  commute: Footprints, family: Users, work: BriefcaseBusiness, other: CalendarDays,
};

const ConstraintsPage = lazy(() => import('../ui/Constraints').then(m => ({ default: m.ConstraintsPage })));

export function RoutinesPage() {
  const hash = useHash();
  if (routeQuery(hash).get('constraints') === '1') {
    return <Suspense fallback={<div className="page"><h1 className="page-title">长期约束</h1><Skeleton rows={2} /></div>}>
      <ConstraintsPage />
    </Suspense>;
  }
  return <RoutineSchedule />;
}

function RoutineSchedule() {
  const [editing, setEditing] = useState<RoutineRow | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const [picking, setPicking] = useState(false);
  const today = useDayBook(todayISO);
  const hash = useHash();
  const drafted = routeQuery(hash).get('new')?.trim();
  useEffect(() => { if (drafted) setEditing('new'); }, [drafted, hash]);
  const { data, ready, error } = useLive(async () => {
    const [rows, anchor, weekStartsOnMonday] = await Promise.all([
      all('routine'), settingGet('anchor_date'), settingGet('week_starts_on_monday'),
    ]);
    const ctx: RoutineContext = {
      anchor_date: anchor ?? weekStart(today),
      week_starts_on_monday: weekStartsOnMonday === '0' ? 0 : 1,
    };
    const now = new Date();
    const entries = rows.filter(row => !row.archived_at).map(row => {
      const ruleEnd = row.rrule ? parseRrule(row.rrule)?.until : null;
      const end = row.end_date && ruleEnd ? (row.end_date < ruleEnd ? row.end_date : ruleEnd) : row.end_date ?? ruleEnd;
      const next = end && end < today ? undefined : nextRoutine(row, ctx, now);
      return { row, end, next, ended: Boolean(end && end <= today && !next) };
    }).sort((a, b) =>
      (a.next?.date ?? '9999').localeCompare(b.next?.date ?? '9999')
      || (a.next?.start_time ?? '').localeCompare(b.next?.start_time ?? '')
      || a.row.title.localeCompare(b.row.title, 'zh'));
    return { entries, ctx };
  }, [today], null);

  if (error) return <div className="page"><LoadError retry={invalidate} /></div>;
  if (!ready || !data) return <div className="page"><h1 className="page-title">日常</h1><Skeleton rows={5} /></div>;
  const { entries, ctx } = data;
  const active = entries.filter(e => !e.ended);
  const ended = entries.filter(e => e.ended);
  const template = TEMPLATES.find(t => active.some(e => e.row.preset_id === t.id));

  const toggleEnd = async (row: RoutineRow) => {
    const stop = !row.end_date;
    await runAction(() => put('routine', { ...row, end_date: stop ? today : null, updated_at: new Date().toISOString() }));
    await undoable(stop ? '这条日程今天结束' : '已取消结束日期', () => put('routine', row));
  };

  const renderRow = ({ row, end, next, ended }: { row: RoutineRow; end?: string | null; next?: RoutineInstance; ended: boolean }) => {
    const Icon = ROUTINE_ICONS[row.category] ?? CalendarDays;
    return <li className="routine-row surface" key={row.id} data-category={row.category}>
      <button type="button" className="routine-entry" onClick={() => setEditing(row)} aria-label={'编辑 ' + row.title}>
        <span className="icon-tile routine-entry__icon"><Icon size={19} aria-hidden="true" /></span>
        <span className="routine-entry__text">
          <strong className="task-title">{row.title}</strong>
          <span className={next ? 'routine-entry__next num' : 'meta'}>
            {next ? '下次 ' + occurrenceLabel(next, today) : ended ? '已于 ' + end + ' 结束' : '暂无下一次安排'}
          </span>
          <span className="meta task-title">{routinePattern(row, ctx)} · {catLabel(row.category)}{row.location ? ' · ' + row.location : ''}</span>
        </span>
      </button>
      <details className="routine-menu">
        <summary className="iconbtn" aria-label={row.title + '的更多操作'}><EllipsisVertical size={18} aria-hidden="true" /></summary>
        <div className="routine-menu__actions card">
          {!(row.source === 'ics' && isSingleDayRoutine(row)) && <button className="btn btn--quiet" type="button" onClick={async e => {
            e.currentTarget.closest('details')?.removeAttribute('open');
            await toggleEnd(row);
          }}>{row.end_date ? '取消结束日期' : '今天为止'}</button>}
          <button className="btn btn--quiet" type="button" onClick={async () => {
            const undo = await runAction(() => archiveRoutine(row.id));
            await undoable('已归档日程', undo);
          }}>归档</button>
        </div>
      </details>
    </li>;
  };

  return (
    <div className="page routines-page">
      <header className="page__head routines-heading">
        <div><a className="meta" href="#/tasks">‹ 全部事务</a><h1 className="page-title">日常</h1><p className="meta">管理固定日程和导入的单次安排。</p></div>
        <div className="row gap8">
          <details className="routine-menu">
            <summary className="btn">更多</summary>
            <div className="routine-menu__actions card">
              <button className="btn btn--quiet" type="button" onClick={e => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                setImporting(true);
              }}><FileDown size={14} aria-hidden="true" />导入日历</button>
              <button className="btn btn--quiet" type="button" onClick={e => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                setPicking(true);
              }}><Layers size={14} aria-hidden="true" />使用模板</button>
              {template && <button className="btn btn--quiet" type="button" onClick={async e => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                const n = await runAction(() => retireTemplate(template.id));
                toast('已收起 ' + n + ' 条模板日程');
              }}>收起「{template.label}」模板</button>}
            </div>
          </details>
          <button className="btn btn--primary" type="button" onClick={() => setEditing('new')}><Plus size={16} aria-hidden="true" />新增日常</button>
        </div>
      </header>

      <a className="card row gap8" href="#/routine?constraints=1">
        <div className="col gap0 grow">
          <strong className="card-title">长期约束</strong>
          <span className="meta">记录想减少或停止的行为发生了几次</span>
        </div>
        <span className="meta">管理</span>
      </a>

      {active.length ? (
        <Section title="进行中的日常">
          <ul className="routine-list">{active.map(renderRow)}</ul>
        </Section>
      ) : <EmptyState title="没有进行中的固定日程" hint="添加上课、周会或训练，到了日期就会出现在今日页。" />}

      {ended.length > 0 && <details className="card routine-options">
        <summary>已结束的日常 · {ended.length} 条</summary>
        <ul className="routine-list">{ended.map(renderRow)}</ul>
      </details>}

      {editing && <RoutineEditor key={editing === 'new' ? 'new' : editing.id}
        initial={editing === 'new' ? null : editing}
        suggested={editing === 'new' && drafted ? routineDraft(routeQuery(hash), today, drafted) : null}
        ctx={ctx} today={today} close={() => {
          setEditing(null);
          if (drafted) replaceRouteQuery('#/routine', new URLSearchParams());
        }} />}
      {importing && <ImportPreview ctx={ctx} onClose={() => setImporting(false)} />}
      <TemplatePicker open={picking} onClose={() => { setPicking(false); invalidate(); }} />
    </div>
  );
}

function occurrenceLabel(instance: RoutineInstance, today: string): string {
  const offset = diffDays(today, instance.date);
  const extraDate = offset > 0 && offset <= 7 ? ' ' + instance.date.slice(5).replace('-', '/') : '';
  return dayLabel(instance.date, today) + extraDate + ' ' + instance.start_time + '–' + instance.end_time;
}

function RoutineEditor({ initial, suggested, ctx, today, close }: {
  initial: RoutineRow | null; suggested: RoutineRow | null; ctx: RoutineContext; today: string; close: () => void;
}) {
  const [row, setRow] = useState(() => initial ?? suggested ?? blank(today));
  const [mode, setMode] = useState<'sentence' | 'form'>(initial || suggested ? 'form' : 'sentence');
  const [words, setWords] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const validRule = row.rrule ? !!parseRrule(row.rrule) : row.weekdays.length > 0;
  const validDates = !(row.start_date && row.end_date && row.end_date < row.start_date);
  const validTimes = row.start_time && row.end_time && row.start_time !== row.end_time;
  const valid = !!row.title.trim() && validRule && validTimes && validDates;
  const next = valid ? nextRoutine(row, ctx, new Date()) : undefined;

  async function preview() {
    if (!words.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = parseRoutineNL(words, today);
      if (!result.draft) { setError(result.why ?? '没读出重复日期和时间。可切换到表单填写。'); return; }
      setRow(result.draft);
      setMode('form');
    } catch {
      setError('暂时没读出这句话，可以改用表单。');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const saved = await runAction(() => saveRoutine({ ...row, title: row.title.trim() }));
      close();
      if (initial) await undoable('已保存日程', () => saveRoutine(initial).then(() => {}));
      else await undoable('已新增日程', () => archiveRoutine(saved.id).then(() => {}));
    } catch {
      setError('这次没有保存成功，请再试一次。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open title={initial ? '编辑日常' : '新增日常'} onClose={close}
      hint={suggested ? '核对重复日期和时段，再保存日常。' : undefined} footer={
      <div className="routine-save">
        {mode === 'form' && valid && <p className="meta" aria-live="polite">
          {routinePattern(row, ctx)} · {next ? '下次 ' + occurrenceLabel(next, today) : '暂无下一次安排'}
        </p>}
        {mode === 'sentence'
          ? <button className="btn btn--primary" type="button" disabled={busy || !words.trim()} onClick={() => void preview()}>预览日程</button>
          : <button className="btn btn--primary" type="button" disabled={busy || !valid} onClick={() => void save()}>{busy ? '保存中…' : '保存日常'}</button>}
      </div>
    }>
      {!initial && <div className="seg routine-seg" role="group" aria-label="录入方式">
        <button type="button" aria-pressed={mode === 'sentence'} disabled={busy} onClick={() => { setError(''); setMode('sentence'); }}>一句话</button>
        <button type="button" aria-pressed={mode === 'form'} disabled={busy} onClick={() => { setError(''); setMode('form'); }}>表单填写</button>
      </div>}
      {mode === 'sentence' ? <label className="field routine-input">
        <span className="field__label">这件事多久做一次？</span>
        <textarea className="input" value={words} placeholder="每周三晚上 19:30 健身 90 分钟" onChange={e => setWords(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void preview(); } }} />
      </label> : <div className="routine-input"><RoutineForm row={row} onChange={patch => {
        setError('');
        setRow(prev => ({ ...prev, ...patch }));
      }} /></div>}
      {error && <p className="warn-line meta" role="alert">{error}</p>}
    </Sheet>
  );
}

function routineDraft(query: URLSearchParams, today: string, title: string): RoutineRow {
  const requestedWeekday = Number(query.get('weekday'));
  const day = Number.isInteger(requestedWeekday) && requestedWeekday >= 1 && requestedWeekday <= 7 ? requestedWeekday : weekdayOf(today);
  const interval = query.get('interval') === '2' ? 2 : 1;
  const last = query.get('last') ?? '';
  const start_date = isValidDate(last) && last <= today && weekdayOf(last) === day
    ? addDays(last, interval * 7 * Math.max(1, Math.ceil(diffDays(last, today) / (interval * 7))))
    : addDays(today, (day - weekdayOf(today) + 7) % 7);
  const start = query.get('start') ?? '';
  const minutes = Number(query.get('minutes'));
  const hasTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(start) && Number.isInteger(minutes) && minutes > 0 && minutes < 1440;
  return {
    ...blank(today), title, start_date, weekdays: [day],
    rrule: interval === 2 ? 'FREQ=WEEKLY;INTERVAL=2;BYDAY=' + ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][day - 1] : null,
    start_time: hasTime ? start : '', end_time: hasTime ? toHM(parseHM(start) + minutes) : '',
  };
}

function blank(today: string): RoutineRow {
  const now = new Date().toISOString();
  return {
    id: 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: '', category: 'other', location: null, weekdays: [1], week_parity: 'all', rrule: null,
    start_time: '09:00', end_time: '10:00', start_date: today, end_date: null,
    cancel_dates: [], move_dates: {}, overrides: {}, color: null, locked: 0,
    preset_id: null, source: 'manual', external_id: null, archived_at: null,
    created_at: now, updated_at: now,
  };
}
