import { useEffect, useMemo, useRef, useState } from 'react';
import { addDays, formatDuration, localISODate, nowMinutes, parseHM, PLAN_AHEAD_DAYS, toHM } from '../core/date';
import { conflictsWith, duration, minutesInBook, overlaps, rangeLabel, readEntry, suggestions, type EntryMode } from '../core/timeline';
import { isPlanDone } from '../core/plan';
import { createManaged } from '../db/management';
import { recognizeGoal, cycleStatus } from '../core/management';
import { estimateFor, related } from '../core/advice';
import { adviceData } from '../db/advice';
import { normalize } from '../core/normalize';
import { all } from '../db/db';
import { cancelTimer, commitQuickLog, dayView, editLog, exactPlannedTask, quickLogTiming, shiftSlotToDate,
  startTimer, timerState, todayLedger, type DayView } from '../db/day';
import { planNewTask, planTask, saveDeadlineTask } from '../db/task';
import { existingSlot, retime, slotFields, timedBlocks } from '../db/timeline';
import type { PlanPriority, TaskRow } from '../types';
import type { AdvancedEntry, Entry, Preview } from './entry';
import { suggestPlanWindow } from '../db/llm';
import { useModelAvailable, useModelSuggestion } from './modelSuggestion';
import { parseQuick } from '../core/quicklog';
import { Sheet } from './sheet';
import { useLive } from './live';
import { undoable } from './toast';

interface Props {
  initial: Entry; view: DayView;
  onClose: () => void;
  onAxis: (entry: Entry) => void;
  onPreview: (value: Preview | null) => void;
  onSaved: (id: string, date: string) => void;
  onAdvanced: (mode: EntryMode, draft: AdvancedEntry) => void;
}
const modes = { log: '记一笔', plan: '排一件', timer: '正在做' };
const priorities = { normal: '普通', important: '重要', must: '必须做' };
type Timing = { start: number | null; minutes: number | null };

export function EntrySheet({ initial, view, onClose, onAxis, onPreview, onSaved, onAdvanced }: Props) {
  const [mode, setMode] = useState(initial.mode);
  const [text, setText] = useState(initial.title ?? initial.task?.title ?? '');
  const [selected, setSelected] = useState(initial.task);
  const [captured, setCaptured] = useState<ReturnType<typeof readEntry>>();
  const drafts = useRef<Partial<Record<EntryMode, { manual: Timing | null; day?: string; custom: boolean }>>>({});
  const [manual, setManual] = useState<Timing | null>(initial.picked ? { start: initial.start ?? null, minutes: initial.minutes ?? null } : null);
  const [problem, setProblem] = useState('');
  const [chosenDay, setDay] = useState<string | undefined>(initial.picked ? view.date : undefined);
  const [importance, setImportance] = useState<PlanPriority | undefined>(initial.priority);
  const [alarm, setAlarm] = useState(initial.remind);
  const [custom, setCustom] = useState(false);
  const [detached, setDetached] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const { data: tasks } = useLive(() => all('task'), [], []);
  const { data: counts } = useLive(async () => {
    const freq = new Map<string, number>();
    for (const row of await all('plan_slot')) if (row.task_id) freq.set(row.task_id, (freq.get(row.task_id) ?? 0) + 1);
    return freq;
  }, [], new Map<string, number>());
  const now = nowMinutes(new Date()), book = todayLedger(), cut = view.cut_hour;
  const log = mode === 'log', timer = mode === 'timer';
  const fixed = initial.slot || initial.log;
  const parsed = captured ?? readEntry(selected || fixed ? '' : text, view.date, localISODate(), now, cut, mode);
  const title = (fixed || detached && captured ? text : selected?.title ?? parsed.title).trim();
  const date = timer ? book : fixed ? view.date : chosenDay ?? parsed.date;
  const [later,setLater] = useState(false);
  const [ignore,setIgnore] = useState('');
  const [ignoreDue,setIgnoreDue] = useState('');
  const wall = localISODate();
  const fresh = mode === 'plan' && !fixed && !selected && !initial.routine;
  const goal = fresh && ignore !== text && !manual && parsed.start == null && !chosenDay && !view.is_future ? recognizeGoal(text,wall) : undefined;
  const managed = fresh && (later || !!goal);
  const due = text && ignoreDue === text ? null : parsed.due;
  const deadline = !!due && mode === 'plan' && parsed.deadline && !manual && !initial.slot;
  const { data: other } = useLive(async () => date !== view.date && date <= addDays(book, PLAN_AHEAD_DAYS) ? dayView(date) : null, [date, view.date], null);
  const day = date === view.date ? view : other;
  const blocks = useMemo(() => day ? timedBlocks(day) : null, [day]);
  const openRows = (day?.list_rows ?? []).filter(r => !isPlanDone(r.item?.bucket) && !['excluded','dropped'].includes(r.item?.bucket ?? ''));
  const linked = new Set([...(day?.list_rows ?? []).map(r => r.slot.task_id), ...(blocks?.plans ?? []).map(b => b.task_id)]);
  const automatic = !detached && log && !selected && !initial.routine ? exactPlannedTask(title, tasks.filter(t => linked.has(t.id))) : null;
  const taskId = selected?.id ?? automatic?.id ?? null;
  const explicitStart = manual ? manual.start : parsed.start ?? initial.start ?? null;
  const candidates = selected ? openRows.filter(r => r.slot.task_id === selected.id) : [];
  const defaultAnchor = mode === 'plan' && !manual && !parsed.window && explicitStart == null &&
    candidates.length === 1 && candidates[0].slot.start_time ? parseHM(candidates[0].slot.start_time) : null;
  const source = initial.slot ?? (!log && taskId ? existingSlot(openRows, taskId, explicitStart ?? defaultAnchor, timer)
    ?? (timer ? blocks?.plans.find(b => b.task_id === taskId)?.slot : undefined) : undefined);
  const priority = importance ?? source?.priority ?? 'normal';
  const remind = alarm ?? source?.remind_at;
  const adviceTasks = mode === 'plan' && tasks.length > 0 ? tasks : null;
  const { data: advice } = useLive(
    () => adviceTasks ? adviceData(adviceTasks, book) : Promise.resolve(null),
    [adviceTasks, book], null,
  );
  const identity = useMemo(()=>({title,group:advice?.names.get(normalize(title)),parent_id:tasks.find(t=>t.id===taskId)?.parent_id}),[title,taskId,advice,tasks]);
  const typical = useMemo(()=>advice && estimateFor(identity,advice.samples),[identity,advice]);
  const similar = useMemo(()=>{
    const matches = new Map<string,string>();
    if (fresh && title.length>=2) for (const t of tasks) {
      const kind=related(identity,{...t,group:advice?.names.get(normalize(t.title))});
      if (kind) matches.set(t.id,kind);
    }
    return matches;
  },[identity,tasks,fresh,title,advice]);
  const ranked = useMemo(() => {
    const rank = new Map(openRows.map(r => [r.slot.task_id, r.item?.bucket === 'partial' ? 1 : 0]));
    const done = new Set([...(day?.list_rows ?? []).filter(r => isPlanDone(r.item?.bucket)).map(r => r.slot.task_id),
      ...(blocks?.plans ?? []).filter(b => isPlanDone(b.item?.bucket)).map(b => b.task_id)]);
    const order = (t: TaskRow) => rank.get(t.id) ?? (t.due_date ? 2 : counts.has(t.id) ? 3 : 4);
    return tasks.filter(t => !t.deadline_completed_on && !done.has(t.id) &&
      (log ? linked.has(t.id) : ['ready','doing','vague'].includes(t.state) || t.hold?.kind==='later') && !['dropped','done'].includes(t.state)
      && (t.title.toLowerCase().includes(title.toLowerCase()) || similar.has(t.id)))
      .sort((a,b) => Number(similar.get(b.id)==='同名')-Number(similar.get(a.id)==='同名') || order(a) - order(b) || (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999')
        || (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0));
  }, [day, tasks, title, counts, log, blocks,similar]);
  const clock = minutesInBook(now, cut);
  const window = parsed.window?.from === 0 && parsed.window.to === 1440 ? null : parsed.window;
  const base = Math.max(420, cut * 60, date === book ? clock : 0);
  const from = window ? Math.max(base, window.from) : base;
  const until = window ? window.to : Math.min(1380, cut * 60 + 1440);
  const occupied = (blocks?.busy ?? []).filter(b => b.id !== source?.id);
  const estimate = parsed.minutes ?? initial.minutes ?? (log ? null : source?.minutes ?? tasks.find(t => t.id === taskId)?.estimate_min ?? null);
  const suggested = mode === 'plan' && window && !deadline ? suggestions(occupied, from, until, estimate ?? 1)[0]?.start : undefined;
  const minutes = timer ? null : manual ? manual.minutes : parsed.start != null ? parsed.minutes : estimate;
  const rawStart = timer ? now : manual ? manual.start : parsed.start ?? suggested ?? defaultAnchor ?? ((initial.mode === 'timer' && log || window) ? null : initial.start) ?? null;
  const start = rawStart == null ? null : minutesInBook(rawStart % 1440, cut);
  const end = start != null && minutes ? start + minutes : null;
  const range = start != null && end != null ? { start, end } : null;
  const span = range ?? (mode === 'plan' && start != null ? { start, end: start + 1 } : null);
  const conflicts = span && !managed && !deadline ? (log ? blocks?.actual ?? [] : occupied)
    .filter(b => b.id !== initial.log?.id && conflictsWith(span, b)).sort((a,b) => a.start - b.start) : [];
  const conflict = conflicts[0];
  const model = useModelAvailable(mode === 'plan');
  const canAsk = model && mode === 'plan' && !deadline && start == null && !!title && !parsed.window;
  const { ask, reply } = useModelSuggestion<string>(canAsk ? date + '|' + text : '');
  const proposed = reply?.status === 'ready' ? parseQuick(reply.value + ' 安排').window : null;
  const choice = proposed ? suggestions(occupied, Math.max(base, proposed.from), proposed.to, minutes || 30)[0] : null;
  const options = suggestions(occupied, conflict && start != null ? Math.max(start, base) : from, conflict ? 1380 : until, minutes || 30);
  const startedOn = start != null && start >= 1440 ? addDays(date, 1) : date;
  const future = log && quickLogTiming({ date, calendar_date: startedOn, cut_hour: cut }, start == null ? null : start % 1440, end == null || start == null ? null : start % 1440 + (minutes ?? 0)).future;
  const crossesCut = mode === 'plan' && !managed && !deadline && end != null && end > cut * 60 + 1440;
  const invalid = managed ? busy || !text.trim() : !day || !title || busy || !!source && source.id === day?.timer?.slot_id || (!deadline && (log ? future || !minutes : day.settled || date < book || date > addDays(book, PLAN_AHEAD_DAYS))) ||
    minutes != null && (minutes < 1 || minutes >= 1440 || !Number.isInteger(minutes)) || timer && !!view.timer;
  const label = managed ? later ? '放入待安排' : '保存目标' : deadline ? '记为截止事项' : timer ? '开始计时' : log ? initial.log ? '保存实录' : '记下'
    : start != null ? '排进 ' + toHM(start) : source ? '保留在随时可做' : '放入随时可做';
  useEffect(() => {
    onPreview(start == null || managed || deadline || date !== view.date ? null : { start, end: end ?? start + 15, title: title || modes[mode], mode });
    return () => onPreview(null);
  }, [start, end, mode, date, title, managed, deadline, view.date, onPreview]);
  const choose = (value: Timing) => setManual(value);
  const changeMode = (next: EntryMode) => {
    if (next === mode) return;
    drafts.current[mode] = { manual, day: chosenDay, custom };
    const draft = drafts.current[next];
    setMode(next);
    setCustom(draft?.custom ?? false);
    // 实录没有排期日期控件，切换模式时只恢复该模式自己的日期。
    setDay(draft?.day);
    if (draft) setManual(draft.manual);
    else if (mode === 'timer' && next === 'log') choose({ start: Math.max(cut * 60, clock - 30), minutes: Math.min(clock - cut * 60, 30) || null });
    else setManual(null);
  };
  async function save(acceptConflict = false) {
    if (saving.current || invalid || conflict && !acceptConflict) return;
    setProblem('');
    saving.current = true;
    setBusy(true);
    try {
      if (managed) {
        const result = await createManaged(goal || !due ? text : title, {...goal,due_date:due},undefined,later);
        await undoable(later ? '已放入待安排' : '已保存到事务 · 目标',result.revert);
      } else if (deadline && parsed.due) {
        const saved = await saveDeadlineTask(taskId ? { id: taskId } : { title }, parsed.due);
        if (!saved) throw new Error('截止日期没有变化');
        await undoable('已保存截止事项 · ' + parsed.due, saved.revert);
      } else if (log && minutes) {
        const data = { date, text: title, start_min: start == null ? null : start % 1440,
          end_min: start == null ? null : start % 1440 + minutes, minutes, task_id: taskId, routine_id: initial.routine };
        const result = initial.log ? { log: initial.log, revert: await editLog(initial.log.id, {
          start_time: start == null ? null : toHM(start), end_time: end == null ? null : toHM(end), minutes,
        }) } : await commitQuickLog(data);
        if (!result.revert) throw new Error('实录已变化，请重新打开');
        await undoable('已记到 ' + date.slice(5) + ' · ' + (range ? rangeLabel(range) : formatDuration(minutes)), result.revert);
        onSaved(result.log.id, date);
      } else {
        const edit = { start, minutes, priority, remind: remind || undefined, due_date: due };
        const fields = slotFields(edit);
        const result = source ? timer ? { slot: source, revert: async () => {} } : await retime(source, edit)
          : taskId ? await planTask(taskId, date, fields, { due_date: due }) : await planNewTask({ title }, date, fields, { due_date: due });
        if (!result?.slot || !result.revert) throw new Error('计划已变化或重复，请核对时间');
        const undo = result.revert;
        if (timer) {
          const running = await startTimer(result.slot.id).catch(() => null);
          if (!running) { await undo(); throw new Error('未能开始计时，请检查正在计时的事项'); }
          await undoable('已开始计时 · ' + title, async () => {
            if ((await timerState())?.started_at !== running.started_at) return;
            await cancelTimer(running); await undo();
          });
        } else await undoable('已排到 ' + date.slice(5) + ' · ' + (range ? rangeLabel(range) : start != null ? toHM(start) + ' 起' : '随时可做'), undo);
        onSaved(result.slot.id, date);
      }
      onClose();
    } catch (error) {
      setProblem(error instanceof Error && error.name === 'Error' ? error.message : '保存失败，请核对后重试');
    } finally { saving.current = false; setBusy(false); }
  }
  const canPick = !fixed && !selected && !initial.routine;
  const [showMatches, setShowMatches] = useState(false);
  const fixedTitle = !!initial.slot || !!initial.log;
  return <Sheet open title={fixedTitle ? initial.log ? '调整实录' : '调整计划' : '时间安排'}
    onClose={onClose} dismissible={!busy} compact header={!fixed && <div className="seg" role="group" aria-label="记录方式">
        {(['log','plan','timer'] as const).filter(k => k === 'log' ? !view.is_future :
          view.editable && !view.settled && (k !== 'timer' || view.is_today && !view.timer)).map(k =>
          <button key={k} className="seg__btn" aria-pressed={mode === k} onClick={() => changeMode(k)}>{modes[k]}</button>)}
      </div>} footer={<>
      <button type="button" className="btn btn--primary grow" disabled={invalid} onClick={() => void save(!!conflict)}>
        {busy ? '保存中…' : conflict ? '仍然重叠' + (log ? '记录' : '安排') : label}
      </button>
    </>}>
    <div className="entry-panel">
      {fixedTitle ? <strong className="task-title">{title}</strong> : <input type="text" className="input" data-entry="title"
        autoFocus={!text} autoComplete="off" aria-label="事项名称" placeholder={log ? '做了什么？可写「刚才看书40分钟」' : '输入新事项，或搜索已有事项'}
        value={text} onChange={e => { setShowMatches(false); setText(e.target.value); setCaptured(undefined); setSelected(undefined); setDetached(false); }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save(); }} />}
      {mode==='plan' && !fixed && <div className="entry-strip entry-days">
        {[wall,addDays(wall,1)].map((d,i)=><button key={d} className="entry-chip" aria-pressed={!managed&&!deadline&&date===d}
          onClick={()=>{setDay(d);setLater(false);setIgnore(text);setIgnoreDue(text);}}>{i?'明天':'今天'}</button>)}
        <input type="date" className="entry-chip" aria-label="选择排期日期" value={date} min={book} max={addDays(book,PLAN_AHEAD_DAYS)}
          onChange={e=>{if(e.target.value){setDay(e.target.value);setLater(false);setIgnore(text);setIgnoreDue(text);}}}/>
        {fresh && <button className="entry-chip" aria-pressed={later} onClick={()=>setLater(!later)}>有空再做</button>}
      </div>}
      {goal && <button className="entry-chip" onClick={()=>setIgnore(text)}>{goal.target ? '目标 '+goal.target.total+' '+goal.target.unit : cycleStatus(goal.cycle!,[],wall).label} ×</button>}
      {deadline && <button className="entry-chip" onClick={()=>setIgnoreDue(text)}>{due} 截止 ×</button>}
      {fresh && ranked.some(t=>similar.has(t.id)) && <p className="meta">找到相似事务，点选可沿用。直接保存会单独新建。</p>}
      {canPick && ranked.length > 0 && <div className="entry-strip" aria-label="匹配事项">
        {ranked.slice(0, showMatches ? ranked.length : 12).map(t => <button key={t.id} className="chip" type="button" title={t.title}
          onClick={() => { setCaptured(parsed); setSelected(t); setText(t.title); setDetached(false); }}>
          {similar.has(t.id) ? similar.get(t.id)+' · ' : ''}{linked.has(t.id) ? '当日 · ' : t.hold?.kind==='later' ? '待安排 · ' : ''}{t.title}</button>)}
        {!showMatches && ranked.length > 12 && <button className="entry-link" onClick={() => setShowMatches(true)}>显示全部 {ranked.length} 件</button>}
      </div>}
      {(selected || automatic) && !fixed && <div className="row spread meta">
        <span className="task-title">{source && !timer ? '调整已有排期' : '已关联'} · {selected?.title ?? automatic?.title}</span>
        <button className="btn btn--text btn--sm" onClick={() => { setSelected(undefined); setDetached(true); }}>取消关联</button>
      </div>}
      {managed ? <p className="meta">保存到事务，不创建每日安排。{due && due+' 截止'}</p> : deadline ? <p className="meta">截止于 {parsed.due} · {title}</p> : !timer ? <>
        {!log && typical && <button className="entry-chip" aria-pressed={minutes===typical.minutes} onClick={()=>choose({start,minutes:typical.minutes})}>
          采用{typical.source}估时 {typical.minutes} 分 · {typical.count} 次实录</button>}
        <div className="entry-times">
          <input className="input num" aria-label="开始时间" type="time" value={start == null ? '' : toHM(start)}
            onChange={e => choose({ start: e.target.value ? parseHM(e.target.value) : null, minutes })} />
          <span>至</span>
          <input className="input num" aria-label="结束时间" type="time" value={end == null ? '' : toHM(end)} disabled={start == null}
            onChange={e => choose({ start, minutes: e.target.value && start != null ? duration(start % 1440, parseHM(e.target.value)) : null })} />
        </div>
        <div className="entry-strip">
          {[15,30,60].map(m => <button className="entry-chip" key={m} aria-pressed={minutes === m}
            onClick={() => { choose({ start, minutes: m }); setCustom(false); }}>{m === 60 ? '1 小时' : m + ' 分'}</button>)}
          <button className="entry-chip" aria-pressed={custom} onClick={() => setCustom(!custom)}>自定</button>
          {!log && <button className="entry-chip" aria-pressed={!minutes} onClick={() => choose({ start, minutes: null })}>不定</button>}
          {log && date === book && <button className="entry-chip" onClick={() => choose(start != null && start < clock
            ? { start, minutes: clock - start } : { start: clock - Math.min(clock - cut * 60, minutes || 30), minutes: Math.min(clock - cut * 60, minutes || 30) })}>截至现在</button>}
        </div>
        {custom && <label className="row gap8">分钟<input type="number" className="input" min={1} max={1439} inputMode="numeric"
          value={minutes ?? ''} onChange={e => choose({ start, minutes: Number(e.target.value) || null })} /></label>}
        {!log && <div className="entry-strip">
          {(Object.keys(priorities) as PlanPriority[]).map(k => <button key={k} className="entry-chip" aria-pressed={priority === k}
            onClick={() => setImportance(k)}>{priorities[k]}</button>)}
          {priority === 'must' && <label className="entry-alarm">提醒<input type="time" aria-label="提醒时间" value={remind || ''} onChange={e => setAlarm(e.target.value)} /></label>}
        </div>}
        {conflict && <div role="status" className="entry-conflict">
          {'point' in conflict && conflict.point ? '这段时间包含「' + conflict.title + '」的开始时间 ' + toHM(conflict.start)
            : '与「' + conflict.title + '」重叠' + (range ? ' ' + formatDuration(overlaps(range, conflict)) : '，开始时间已被占用')}{conflicts.length > 1 && '，另有 ' + (conflicts.length - 1) + ' 处冲突'}
          {range && conflict.start > range.start && <button className="btn btn--text btn--sm" onClick={() => choose({ start, minutes: conflict.start - range.start })}>
            缩短至 {formatDuration(conflict.start - range.start)}</button>}
        </div>}
        {!log && (start == null || conflict) && <div className="entry-strip">
          {date === book && start == null && <button className="entry-chip" onClick={() => choose({ start: clock, minutes: minutes || 30 })}>现在开始</button>}
          {options.map(r => <button key={r.start} className="entry-chip" onClick={() => choose({ start: r.start, minutes: r.end - r.start })}>{rangeLabel(r)}</button>)}
          {!options.length && <span className="meta">当前时段没有合适空档</span>}
        </div>}
        {canAsk && <div className="meta">
          {reply?.status === 'loading' ? '正在识别时段…' : proposed ? choice ?
            <button className="entry-chip" onClick={() => choose({ start: choice.start, minutes: choice.end - choice.start })}>
              采用{proposed.label}空档 {rangeLabel(choice)}</button> : proposed.label + '暂无合适空档' :
            <button className="entry-link" onClick={() => void ask(() => suggestPlanWindow(text))}>
              {reply?.status === 'empty' ? '暂无建议，重新识别' : '智能建议时段'}</button>}
          {!reply && '仅发送当前输入，不发送日程'}
        </div>}
        <div className="entry-strip">
          {!log && date === view.date && <button className="entry-link" onClick={() => onAxis({ mode, slot: source, task: selected,
            title: text, start: start ?? undefined, picked: true, minutes: minutes ?? undefined, priority, remind })}>在轴上选</button>}
          {start != null && <button className="entry-link" onClick={() => choose({ start: null, minutes })}>{log ? '只记时长' : '暂不定时间'}</button>}
          {initial.slot && !initial.slot.start_time && <button className="entry-link" disabled={busy} onClick={async () => {
            if (!initial.slot || saving.current) return;
            saving.current = true; setBusy(true);
            try {
              const result = await shiftSlotToDate(initial.slot.id, addDays(view.date, 1));
              if (!result) { setProblem('无法移动到下一天'); return; }
              await undoable('已顺延至 ' + result.copy.date, result.revert);
              onClose();
            } catch { setProblem('无法顺延，请检查排期'); } finally { saving.current = false; setBusy(false); }
          }}>顺延一天</button>}
          {!fixed && <button className="entry-link" onClick={() => onAdvanced(mode, { text, taskId: selected?.id, priority, remind, target: {
            title, date, minutes, start_time: start == null ? null : toHM(start), end_time: end == null ? null : toHM(end),
            due_hint: null, due_date: due,
          } })}>{log ? '更多关联' : '批量与更多'}</button>}
        </div>
      </> : <p className="meta">从现在开始计时，停止后记入实际用时。</p>}
      {crossesCut && <p className="meta">跨过日切时间，按开始时间记入这本账。</p>}
      {source && source.id === day?.timer?.slot_id && <p className="meta warn-line">请先停止或取消这项计时。</p>}
      {problem && <p role="alert" className="meta warn-line">{problem}</p>}
      <p className={'meta task-title' + (future ? ' warn-line' : '')} role="status">
        {managed ? null : future ? '时间尚未结束，请修改时间或切换到排期。' :
          !deadline && !log && (date < book || day?.settled || date > addDays(book, PLAN_AHEAD_DAYS)) ? '这个日期不能排期，请重新选择。' :
          !deadline && !timer && (date + (start != null && start >= 1440 ? ' · 次日凌晨' : '') + ' · ' +
            (minutes ? formatDuration(minutes) : log ? '请选择实际用时' : start == null ? '随时可做' : '只定开始时间') +
            (title && title !== text ? ' · ' + title : ''))}
      </p>
    </div>
  </Sheet>;
}
