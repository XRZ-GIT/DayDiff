import { confirmConflict } from '../ui/decision';
/**
 * 今日页的三个弹层（design §5）：补记、块动作、往空隙里塞一件事。
 * 一律走 Sheet 的单层锁，所以列表选择写成内联行——嵌套弹层会被锁吞掉，
 * 而且「关掉这层还剩什么」会变成猜谜（design §1 P1）。
 */
import { useEffect, useState } from 'react';
import { Play, Trash2 } from 'lucide-react';
import type { DayBlock } from '../db/day';
import {
  dayView, cancelInstance, cancelTimer, commitQuickLog, deleteLog, demoteSlot, dropTask, editLog, exactPlannedTask, plannedTaskChoices,
  promoteSlot, purgeSlot, quickDraft, quickLogTiming, startTimer, stepSlot, todayLedger,
  type QuickDraft,
} from '../db/day';
import { scheduleConflict } from '../db/timeline';
import { stepRange } from '../core/timeline';
import { moveInstance } from '../db/routine';
import { FinishGoal } from './DeadlineTasks';
import { fromBlock, type Entry } from './entry';
import { descOfItem, DescEdit, editDesc, rule } from './JudgeCard';
import { addDays, dayWord, formatDuration, parseHM, toHM } from '../core/date';
import { isPlanDone } from '../core/plan';
import { bucketClass, planStatusLabel, StateMark } from './TimeAxis';
import { lastProgress } from '../core/management';
import { shiftPlan } from './actions';
import { Sheet } from './sheet';
import { toast, undoable } from './toast';
import { runAction, useLive } from './live';

import { MODEL_TASK_LIMIT, suggestTaskLink } from '../db/llm';
import { useModelAvailable, useModelSuggestion } from './modelSuggestion';
import { EditMustReminder, EditPlanPriority } from './PlanPriority';

const spanMin = (start: number | null, end: number | null): number | null =>
  start == null || end == null ? null : (end > start ? end - start : end + 1440 - start);

/* ───────────────────────── 补记 ───────────────────────── */

export interface QuickSheetProps {
  initialText?: string;
  initialMinutes?: number | null;
  open: boolean;
  date: string;
  onClose: () => void;
  /** 从空隙/块带进来的时段：解析读不出钟点时用它兜底，但要点「手动」才生效 */
  preset?: { start: number; end: number } | null;
}

export function QuickSheet({ open, date, onClose, preset, initialText, initialMinutes }: QuickSheetProps) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<{ text: string; date: string; draft: QuickDraft | null } | null>(null);
  const [manual, setManual] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState<{ key: string; id: string | null } | null>(null);
  const modelAvailable = useModelAvailable(open);

  useEffect(() => {
    if (!open) { setText(''); setPreview(null); setManual(false); setFrom(''); setTo(''); setLink(null); return; }
    if (initialText) setText(initialText);
    if (preset) { setFrom(toHM(preset.start)); setTo(toHM(preset.end)); setManual(true); }
  }, [open, preset?.start, preset?.end, initialText]);

  useEffect(() => {
    if (!open || !text.trim()) return;
    let alive = true;
    quickDraft(text, date)
      .then(draft => { if (alive) setPreview({ text, date, draft }); })
      .catch(() => { if (alive) setPreview({ text, date, draft: null }); });
    return () => { alive = false; };
  }, [open, text, date]);

  const current = preview?.text === text && preview.date === date ? preview : null;
  const draft = current?.draft ?? null;
  const p = draft?.parse ?? null;
  const auto = !!p && p.mode !== 'none';
  const useManual = manual || !auto;
  const start = !useManual && p ? p.start_min : (from ? parseHM(from) : null);
  const end = !useManual && p ? p.end_min : (to ? parseHM(to) : null);
  const span = start === end ? null : spanMin(start, end);
  const minutes = span ?? (useManual && (start != null || end != null) ? null : p?.minutes ?? initialMinutes ?? null);
  const title = (p?.text || text).trim();
  const timing = draft ? quickLogTiming({ ...draft, date: draft.calendar_date ? draft.date : date }, start, end) : { date, future: false };
  const { date: logDate, future } = timing;
  const canSave = !!draft && !!title && minutes != null && !future && !saving;
  const choicesDate = open && draft && !future ? logDate : '';
  const { data: dayChoices } = useLive(() => choicesDate ? plannedTaskChoices(choicesDate) : Promise.resolve([]), [choicesDate], []);
  const linkKey = choicesDate ? choicesDate + '\n' + text : '';
  const localMatch = exactPlannedTask(title, dayChoices);
  const selected = link?.key === linkKey ? link : null;
  const linkedId = selected ? dayChoices.find(task => task.id === selected.id)?.id ?? null : localMatch?.id ?? null;
  const linkedTitle = dayChoices.find(task => task.id === linkedId)?.title;
  const canSuggestLink = modelAvailable && !!linkKey && !linkedId && dayChoices.length > 0;
  const suggestionKey = canSuggestLink ? JSON.stringify([linkKey, dayChoices]) : '';
  const { reply: linkSuggestion, ask: askLink } = useModelSuggestion<string>(suggestionKey);
  const suggestedTask = linkSuggestion?.status === 'ready' ? dayChoices.find(task => task.id === linkSuggestion.value) : null;

  async function submit() {
    if (!canSave || minutes == null) return;
    setSaving(true);
    try {
      const r = await runAction(() => commitQuickLog({
        date: logDate, text: title, start_min: start, end_min: end, minutes,
        task_id: linkedId,
      }));
      await undoable('已记到 ' + logDate + ' · ' + formatDuration(minutes), r.revert);
      onClose();
    } catch {
      toast('这次没记下来，请再试一次');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      open={open}
      title="记一笔已经发生的事"
      hint="一句话就行，读不到时间可手动填。"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn--primary" disabled={!canSave} onClick={submit}>记下</button>
        </>
      }
    >
      <label className="field">
        <span className="field__label">事情</span>
        <input
          className="input"
          autoFocus
          value={text}
          placeholder="如 下午帮室友修电脑 40分钟"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); }}
        />
      </label>

      {text.trim() && (
        <div className="preview" aria-live="polite">
          <div className="row wrap">
            <span className="task-title">{title}</span>
            {linkedTitle && <span className="chip task-title">{selected ? '已选' : '本机匹配'}「{linkedTitle}」</span>}
          </div>
          {!current ? <p className="meta">正在读这句话…</p> : !draft ? <p className="meta" role="alert">这次没读到，请关闭后再试一次。</p> : (
            <p className={'meta' + (future ? ' warn-line' : '')}>
              记到 {logDate}
              {start != null && end != null ? ' · ' + toHM(start) + '–' + toHM(end) : ''}
              {future ? ' · 这段时间还没结束，请修改日期或时段。' : minutes == null ? ' · 请填实际时段或写上花了多久。' : ' · ' + formatDuration(minutes)}
            </p>
          )}
        </div>
      )}

      <details hidden={dayChoices.length === 0 || !linkKey}>
        <summary>关联计划（可选）</summary>
        <label className="field">
          <span className="field__label">对应的事项</span>
          <select className="input" disabled={saving} value={linkedId ?? ''} onChange={e => setLink({ key: linkKey, id: e.target.value || null })}>
            <option value="">单独记这一笔</option>
            {dayChoices.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
          </select>
        </label>
        {canSuggestLink && <div className="col gap8">
          <p className="meta">写法不同时可以问模型。会发送这条实录的描述和这天最多 {MODEL_TASK_LIMIT} 个较相关的计划标题。</p>
          <div className="row wrap gap8" aria-live="polite">
            {!linkSuggestion && <button className="btn btn--sm" type="button" disabled={saving}
              onClick={() => void askLink(() => suggestTaskLink(title, dayChoices))}>建议关联</button>}
            {linkSuggestion?.status === 'loading' && <span className="meta">正在获取关联建议…</span>}
            {linkSuggestion?.status === 'empty' && <span className="meta">没有可用的关联建议，可以手动选择或直接记下。</span>}
            {suggestedTask && linkedId !== suggestedTask.id && <>
              <span className="meta task-title">建议关联「{suggestedTask.title}」</span>
              <button className="btn btn--sm" type="button" disabled={saving}
                onClick={() => setLink({ key: linkKey, id: suggestedTask.id })}>采用关联</button>
            </>}
          </div>
        </div>}
      </details>

      <div className="row wrap gap8">
        <label className="field field--sm">
          <span className="field__label">开始</span>
          <input className="input num" type="time" value={useManual ? from : p?.start_min == null ? '' : toHM(p.start_min)} disabled={!useManual} onChange={e => { setFrom(e.target.value); setManual(true); }} />
        </label>
        <label className="field field--sm">
          <span className="field__label">结束</span>
          <input className="input num" type="time" value={useManual ? to : p?.end_min == null ? '' : toHM(p.end_min)} disabled={!useManual} onChange={e => { setTo(e.target.value); setManual(true); }} />
        </label>
      </div>
      {auto && (
        <button className="btn btn--quiet btn--sm" onClick={() => {
          if (!manual) {
            setFrom(p?.start_min == null ? '' : toHM(p.start_min));
            setTo(p?.end_min == null ? '' : toHM(p.end_min));
          }
          setManual(v => !v);
        }}>
          {useManual ? '用句子里的时间' : '手动改时段'}
        </button>
      )}
    </Sheet>
  );
}

/* ───────────────────────── 块动作 ───────────────────────── */

export interface BlockSheetProps {
  onEntry: (entry: Entry) => void;
  open: boolean;
  block: DayBlock | null;
  date: string;
  cutHour: number;
  running: boolean;
  activeId?: string;
  /** 这天结过账就不再给改描述的入口：结账的含义是这天的数定下来了 */
  settled?: boolean;
  onClose: () => void;
}

/** 计划/底图/实录三种块共用一层，动作按块的种类分组：用户不该先想「这是哪张表」 */
export function BlockSheet({ open, block, date, cutHour, running, activeId, settled, onClose, onEntry }: BlockSheetProps) {
  const [detail, setDetail] = useState(false);
  const [saving, setSaving] = useState<'done' | 'shift' | null>(null);
  useEffect(() => { if (!open) setDetail(false); }, [open]);
  if (!block) return <Sheet open={false} title="" onClose={onClose}>{null}</Sheet>;

  const slotId = block.slot && !block.id.startsWith('base:') ? block.slot.id : null;
  const start = block.start % 1440, end = start + (block.end - block.start);
  /** 未来日还没发生：计时和「记一笔已发生的」都不该出现，否则记出来的账对不上那天 */
  const ahead = date > todayLedger();
  const readonly = date < todayLedger();
  const timing = !!slotId && activeId === slotId;
  const canChangePlan = !readonly && !settled && !timing;
  const nextWord = dayWord(addDays(date, 1), todayLedger());
  const clock = { date, calendar_date: start < cutHour * 60 ? addDays(date, 1) : date, cut_hour: cutHour };
  const canRecordPlan = !ahead && !quickLogTiming(clock, start, end).future;
  const bucket = block.item?.bucket;
  const done = isPlanDone(bucket);

  async function savePlan(action: 'done' | 'shift', save: () => Promise<boolean>) {
    if (saving) return;
    setSaving(action);
    try { if (await save()) onClose(); }
    finally { setSaving(null); }
  }

  async function step(delta: number) {
    if (!block?.slot?.start_time || !slotId) return;
    const range = stepRange(block.slot.start_time, block.slot.end_time, delta, cutHour);
    if (!range) { toast('调整后会跨过账本日切时间，请改用调整时段'); return; }
    const conflict = scheduleConflict(await dayView(date), range.start_time, range.end_time, slotId);
    if (conflict && !await confirmConflict(conflict)) return;
    await act(() => stepSlot(slotId, delta), delta > 0 ? '往后挪了 15 分钟' : '往前挪了 15 分钟');
  }

  async function act(fn: () => Promise<(() => Promise<void>) | null>, label: string) {
    try {
      const revert = await runAction(fn);
      if (!revert) { toast('这一步在今天的时间窗里放不下'); return; }
      await undoable(label, revert);
      onClose();
    } catch { toast('计划已有变化，请重新打开后再试'); }
  }

  return (
    <Sheet open={open} title={block.title} hint={hintOf(block)} onClose={onClose} actionFeedback dismissible={!saving}>
      {block.task && <div className="row wrap">
        <span className="meta task-title grow">{lastProgress(block.task)}</span>
        <a className="btn btn--sm" href={'#/tasks?id='+encodeURIComponent(block.task.id)+'&progress=1&d='+date}>进展与详情</a>
      </div>}
      {timing && <p className="meta">正在计时，请先停止或取消计时再调整排期。</p>}
      {!timing && !settled && !ahead && block.kind === 'plan' && block.item && (
        <div className="row wrap gap8" aria-busy={saving === 'done'}>
          <span className={'chip ' + (done ? 'plan-status--done' : bucketClass(bucket))}>
            <StateMark bucket={done ? 'done' : bucket} />{planStatusLabel(bucket)}
          </span>
          {!done && <button className="btn btn--sm btn--quiet" type="button" disabled={!!saving}
            onClick={() => void savePlan('done', () => rule(block.item!, date, 'done'))}>
            {saving === 'done' ? '保存中…' : block.task?.deadline_tracked ? '完成本次' : '仅标记完成'}
          </button>}
          {!readonly && block.task?.deadline_tracked && !block.task.deadline_completed_on &&
            <FinishGoal task={block.task} book={date} disabled={!!saving || timing} onFinished={onClose} />}
        </div>
      )}

      <div className="row wrap gap8">
        <span className="meta num">{block.start_time}–{block.end_time}</span>
        {canChangePlan && block.kind === 'plan' && block.slot && !block.slot.routine_id && block.slot.source !== 'calendar' &&
          !done && !timing && <button className="btn btn--sm" onClick={() => onEntry(fromBlock(block, 'plan'))}>调整时段</button>}
        {block.log && !settled && <button className="btn btn--sm" onClick={() => onEntry(fromBlock(block, 'log'))}>修改实录时间</button>}
        {!timing && block.kind === 'plan' && !ahead && <button className="btn btn--sm" onClick={() => onEntry(fromBlock(block, 'log'))}>补记实际时间</button>}
        {!timing && block.kind === 'plan' && canRecordPlan && !block.item?.log_ids.length && !block.logs?.length &&
          <button className="btn btn--sm btn--primary" disabled={!!saving}
            onClick={async () => {
              if (saving) return;
              setSaving('done');
              try {
                const result = await commitQuickLog({ date, text: block.title, start_min: start % 1440, end_min: end % 1440,
                  minutes: end - start, task_id: block.task_id ?? null, routine_id: block.slot?.routine_id });
                await undoable('已按计划记入实际用时 · ' + formatDuration(end - start), result.revert);
                onClose();
              } catch { toast('保存失败，请重试'); }
              finally { setSaving(null); }
            }}>按计划时间记一笔</button>}
      </div>
      {!settled && (block.item || block.log || slotId) && (
        <div className="group">
          <p className="meta group__title">这条写的是</p>
          <DescEdit
            value={block.log?.note ?? block.title}
            onSave={t => editDesc(block.item
              ? descOfItem(block.item)
              : { task_id: block.slot?.task_id ?? null, log_id: block.log?.id ?? null, slot_id: slotId }, t)}
          />
        </div>
      )}

      {block.log && (
        <div className="group">
          <p className="meta group__title">改这条实录</p>
          <div className="row wrap gap8">
            {[-30, -15, 15, 30].map(d => (
              <button key={d} className="btn btn--sm" disabled={block.log!.start_time == null} onClick={() => act(async () => {
                const s = start;
                const e = Math.max(s + 5, end + d);
                if (quickLogTiming(clock, s, e).future) { toast('这段时间还没结束'); return null; }
                return editLog(block.log!.id, { start_time: toHM(s), end_time: toHM(e) });
              }, (d > 0 ? '加长 ' : '缩短 ') + Math.abs(d) + ' 分钟')}>{d > 0 ? '+' : ''}{d} 分钟</button>
            ))}
            {!settled && <button className="btn btn--sm btn--danger" onClick={async () => {
              const r = await runAction(() => deleteLog(block.log!.id));
              if (r) await undoable('已删除这条实录', r.revert);
              onClose();
            }}>
              <Trash2 size={14} /> 删除
            </button>}
          </div>
          {block.log.start_time == null && <p className="meta">只记了时长，没写时段。</p>}
        </div>
      )}

      {slotId && (
        <div className="group">
          <p className="meta group__title">计划块</p>
          {canChangePlan && <EditPlanPriority slot={block.slot!} />}
          {canChangePlan && <EditMustReminder slot={block.slot!} />}
          <div className="row wrap gap8">
            {!ahead && !readonly && (
              <button className="btn btn--sm" disabled={running} onClick={() => act(async () => {
                const timer = await runAction(() => startTimer(slotId));
                return timer ? () => cancelTimer(timer) : null;
              }, '开始计时，再点停止就入账')}>
                <Play size={14} /> 计时
              </button>
            )}
            {canChangePlan && <button className="btn btn--sm btn--quiet" onClick={() => setDetail(v => !v)}>{detail ? '收起' : '更多动作'}</button>}
          </div>
          {detail && canChangePlan && (
            <div className="row wrap gap8">
              {[-15, 15].map(d => (
                <button key={d} className="btn btn--sm" onClick={() => void step(d)}>
                  {d > 0 ? '后移 15 分' : '前移 15 分'}
                </button>
              ))}
              <button className="btn btn--sm" type="button" disabled={!!saving}
                onClick={() => void savePlan('shift', () => shiftPlan(slotId, addDays(date, 1), block.title))}>
                {saving === 'shift' ? '顺延中…' : '顺延到' + nextWord}</button>
              {block.slot!.planned_mode === 'timed' ? (
                <button className="btn btn--sm" onClick={() => act(() => demoteSlot(slotId), '已改成不定时，还在今天')}>改成不定时</button>
              ) : (
                <button className="btn btn--sm" onClick={() => act(() => promoteSlot(slotId, 9 * 60, block.slot!.minutes ?? 25), '已排进 09:00 的时段')}>排进时段</button>
              )}
              {block.slot!.task_id && (
                <button className="btn btn--sm btn--danger" onClick={() => act(() => dropTask(block.slot!.task_id!), '这件事标成放弃了，格子还在')}>放弃这件事</button>
              )}
              {canChangePlan && (
                <button className="btn btn--sm btn--danger" onClick={async () => {
                  const r = await runAction(() => purgeSlot(slotId));
                  if (r) await undoable('已删掉这一格（已记到的实录留着）', r.revert);
                  onClose();
                }}>
                  <Trash2 size={14} /> 删掉这一格
                </button>
              )}
            </div>
          )}
          {(block.logs ?? []).length > 0 && (
            <ul className="list sub-list">
              {(block.logs ?? []).map(l => (
                <li key={l.id} className="row spread">
                  <span className="meta num">{l.start_time}–{l.end_time} · {formatDuration(l.minutes ?? 0)}</span>
                  {!settled && <button
                    className="btn btn--sm btn--danger"
                    onClick={async () => {
                      const r = await runAction(() => deleteLog(l.id));
                      if (r) await undoable('已删掉这条实录', r.revert);
                    }}
                  >
                    <Trash2 size={14} /> 删这条实录
                  </button>}
                </li>
              ))}
            </ul>
          )}
          {ahead && <p className="meta">这一格排在{dayWord(date, todayLedger())}，那天到了可以记实际。</p>}
        </div>
      )}

      {block.id.startsWith('base:') && canChangePlan && (
        <div className="group">
          <p className="meta group__title">固定日程</p>
          <div className="row wrap gap8">
            <button className="btn btn--sm" onClick={() => act(async () => cancelInstance(date, block.id.split(':')[2]), '今天这一次停开了')}>这次停开</button>
            <button className="btn btn--sm" onClick={() => void act(() => moveInstance(block.id.split(':')[2], date, addDays(date, 1)), '已改到明天同一时段')
              .catch(error => toast(error instanceof Error ? error.message : '这次没有改期。'))}>改到明天</button>
          </div>
          <p className="meta">只动今天，不改规律。</p>
        </div>
      )}
    </Sheet>
  );
}

function hintOf(b: DayBlock): string {
  if (b.log) return '改实录会重算这天的账。';
  if (b.pendingRoutine) return b.pendingRoutine + ' · 来自你在「日常」添加的安排。';
  if (b.id.startsWith('base:')) return '来自你在「日常」添加的固定日程。';
  if (b.slot?.planned_mode === 'list') return '没定时间的东西没有时段，只有今天做不做。';
  return '计划不等于已做。';
}
