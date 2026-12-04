/**
 * 今日页的三个弹层（design §5）：补记、块动作、往空隙里塞一件事。
 * 一律走 Sheet 的单层锁，所以列表选择写成内联行——嵌套弹层会被锁吞掉，
 * 而且「关掉这层还剩什么」会变成猜谜（design §1 P1）。
 */
import { useEffect, useState } from 'react';
import { Play, Trash2 } from 'lucide-react';
import type { DayBlock } from '../db/day';
import {
  cancelInstance, cancelTimer, commitQuickLog, deleteLog, demoteSlot, dropTask, editLog, exactPlannedTask, fillGap, plannedTaskChoices,
  promoteSlot, purgeSlot, quickDraft, quickLogTiming, shiftSlotToDate, startTimer, stepSlot, todayLedger,
  type QuickDraft,
} from '../db/day';
import { moveInstance } from '../db/routine';
import { createTask } from '../db/task';
import { descOfItem, DescEdit, editDesc, rule } from './JudgeCard';
import { all, del } from '../db/db';
import type { TaskRow } from '../types';
import { addDays, dayWord, formatDuration, parseHM, toHM } from '../core/date';
import { Sheet } from './sheet';
import { toast, undoable } from './toast';
import { runAction, useLive } from './live';
import { EmptyState } from './bits';
import { MODEL_TASK_LIMIT, suggestTaskLink } from '../db/llm';
import { useModelAvailable, useModelSuggestion } from './modelSuggestion';
import { EditMustReminder, EditPlanPriority } from './PlanPriority';

const spanMin = (start: number | null, end: number | null): number | null =>
  start == null || end == null ? null : (end > start ? end - start : end + 1440 - start);

/* ───────────────────────── 补记 ───────────────────────── */

export interface QuickSheetProps {
  open: boolean;
  date: string;
  onClose: () => void;
  /** 从空隙/块带进来的时段：解析读不出钟点时用它兜底，但要点「手动」才生效 */
  preset?: { start: number; end: number } | null;
}

export function QuickSheet({ open, date, onClose, preset }: QuickSheetProps) {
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
    if (preset) { setFrom(toHM(preset.start)); setTo(toHM(preset.end)); setManual(true); }
  }, [open, preset?.start, preset?.end]);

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
  const minutes = span ?? (useManual && (start != null || end != null) ? null : p?.minutes ?? null);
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
  open: boolean;
  block: DayBlock | null;
  date: string;
  cutHour: number;
  running: boolean;
  /** 这天结过账就不再给改描述的入口：结账的含义是这天的数定下来了 */
  settled?: boolean;
  onClose: () => void;
}

/** 计划/底图/实录三种块共用一层，动作按块的种类分组：用户不该先想「这是哪张表」 */
export function BlockSheet({ open, block, date, cutHour, running, settled, onClose }: BlockSheetProps) {
  const [detail, setDetail] = useState(false);
  useEffect(() => { if (!open) setDetail(false); }, [open]);
  if (!block) return <Sheet open={false} title="" onClose={onClose}>{null}</Sheet>;

  const slotId = block.slot && !block.id.startsWith('base:') ? block.slot.id : null;
  const start = block.start, end = block.end;
  /** 未来日还没发生：计时和「记一笔已发生的」都不该出现，否则记出来的账对不上那天 */
  const ahead = date > todayLedger();
  const readonly = date < todayLedger();
  const canChangePlan = !readonly && !settled;
  const nextWord = dayWord(addDays(date, 1), todayLedger());
  const clock = { date, calendar_date: start < cutHour * 60 ? addDays(date, 1) : date, cut_hour: cutHour };
  const canRecordPlan = !ahead && !quickLogTiming(clock, start, end).future;

  async function act(fn: () => Promise<(() => Promise<void>) | null>, label: string) {
    const revert = await runAction(fn);
    if (!revert) { toast('这一步在今天的时间窗里放不下'); return; }
    await undoable(label, revert);
    onClose();
  }

  return (
    <Sheet open={open} title={block.title} hint={hintOf(block)} onClose={onClose}>
      {!ahead && block.item && (
        <div className="group">
          <p className="meta group__title">这件事今天算哪种</p>
          <div className="row wrap gap8">
            <button className="btn btn--sm" onClick={() => judge(block, date, 'done', onClose)}>做了</button>
            <button className="btn btn--sm" aria-pressed={block.item.bucket === 'partial'} onClick={() => judge(block, date, 'partial', onClose)}>没做完</button>
            <button className="btn btn--sm" onClick={() => judge(block, date, 'missed', onClose)}>没做</button>
            <button className="btn btn--sm btn--quiet" title="从完成率的分母里拿掉，不算跳过" onClick={() => judge(block, date, 'excluded', onClose)}>这次不算</button>
          </div>
        </div>
      )}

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
                const s = block.start;
                const e = Math.max(s + 5, block.end + d);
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
            {canRecordPlan && block.start_time != null && block.end_time != null && (
              <button className="btn btn--sm" onClick={async () => {
                const r = await runAction(() => commitQuickLog({
                  date, text: block.title, start_min: start, end_min: end,
                  minutes: spanMin(start, end) ?? block.slot!.minutes ?? 0, task_id: block.slot!.task_id,
                }));
                await undoable('已按这段时间记了一笔（计划那格没改）', r.revert);
                onClose();
              }}>就按这段记一笔</button>
            )}
            {canChangePlan && <button className="btn btn--sm btn--quiet" onClick={() => setDetail(v => !v)}>{detail ? '收起' : '更多动作'}</button>}
          </div>
          {detail && canChangePlan && (
            <div className="row wrap gap8">
              {[-15, 15].map(d => (
                <button key={d} className="btn btn--sm" onClick={() => act(() => stepSlot(slotId, d), d > 0 ? '往后挪了 15 分钟' : '往前挪了 15 分钟')}>
                  {d > 0 ? '后移 15 分' : '前移 15 分'}
                </button>
              ))}
              <button className="btn btn--sm" onClick={async () => {
                const r = await runAction(() => shiftSlotToDate(slotId, addDays(date, 1)));
                if (r) {
                  await undoable('已顺延到' + nextWord, r.revert);
                  onClose();
                } else toast('这条排期无法顺延，请查看目标日的计划。');
              }}>顺延到{nextWord}</button>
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
            <button className="btn btn--sm" onClick={() => act(async () => moveInstance(block.id.split(':')[2], date, addDays(date, 1)), '已改到明天同一时段')}>改到明天</button>
          </div>
          <p className="meta">只动今天，不改规律。</p>
        </div>
      )}
    </Sheet>
  );
}

async function judge(block: DayBlock, date: string, state: Parameters<typeof rule>[2], onClose: () => void) {
  if (!block.item) return;
  await runAction(() => rule(block.item!, date, state));
  onClose();
}

function hintOf(b: DayBlock): string {
  if (b.log) return '改实录会重算这天的账。';
  if (b.pendingRoutine) return b.pendingRoutine + ' · 来自你在「日常」添加的安排。';
  if (b.id.startsWith('base:')) return '来自你在「日常」添加的固定日程。';
  if (b.slot?.planned_mode === 'list') return '没定时间的东西没有时段，只有今天做不做。';
  return '计划不等于已做。';
}

/* ───────────────────────── 空隙填充 ───────────────────────── */

export interface GapSheetProps {
  open: boolean;
  date: string;
  gap: { start: number; end: number } | null;
  onClose: () => void;
}

/** 点空隙之后只有两条路：挑一件已有的事，或者当场说一件新的（design §2 三条录入路径之外不加班）。
 * 两条都不设门槛、都不问时长——这一层与「排一件事」用的是同一句话口径（用户 11-24）。 */
export function GapSheet({ open, date, gap, onClose }: GapSheetProps) {
  const [tab, setTab] = useState<'pick' | 'new'>('pick');
  const [q, setQ] = useState('');
  const { data: tasks } = useLive<TaskRow[]>(() => all('task'), [open], []);

  useEffect(() => {
    if (!open) setQ('');
  }, [open]);

  // Radix 关掉这层时还会再渲染一次，那一刻 `gap` 已经是 null：整棵树会因为
  // `Cannot read properties of null (reading 'start')` 白屏（11-24 浏览器实测：
  // 在「说一件新的」里打完字点关闭）。与 BlockSheet 同一处理——关掉就渲染空层，
  // 下面的读数因此不必再逐处判空。
  if (!gap) return <Sheet open={false} title="" onClose={onClose}>{null}</Sheet>;
  const gapWin = gap;
  const gapMin = spanMin(gapWin.start, gapWin.end)!;

  const pickable = tasks
    .filter(t => t.state === 'ready' || t.state === 'doing')
    .sort((a, b) => b.concreteness - a.concreteness)
    .slice(0, 8);

  const placed = (mins: number | null): string =>
    mins ? toHM(gapWin.start) + '–' + toHM(gapWin.start + mins) : toHM(gapWin.start) + ' 起，没定多久';

  async function pick(t: TaskRow) {
    const r = await runAction(() => fillGap(date, gapWin.start, t.id, t.estimate_min));
    if (!r) { toast('这件事没找着了，回今天再试'); return; }
    await undoable('已排进 ' + placed(t.estimate_min), r.revert);
    onClose();
  }

  async function createAndPick() {
    if (!q.trim()) return;
    const created = await runAction(() => createTask({ title: q.trim(), origin: 'manual' }));
    // 点空隙只回答「从几点起」，不回答「这件事多久」：时长留到散场记实际那笔（用户 11-24）
    const r = await runAction(() => fillGap(date, gapWin.start, created.row.id, created.row.estimate_min));
    if (!r) { toast('这一格没排上，回今天再试'); return; }
    await undoable('已新建并排进 ' + placed(created.row.estimate_min), async () => {
      await r.revert();
      await del('task', created.row.id);
    });
    onClose();
  }

  return (
    <Sheet
      open={open}
      title={toHM(gapWin.start) + '–' + toHM(gapWin.end) + ' 空着'}
      hint={gapMin >= 15 ? '钉在 ' + toHM(gapWin.start) + ' 起，做完了再记实际花了多久。' : '空隙不到一刻钟，硬塞进去也做不完。'}
      onClose={onClose}
      footer={
        <div className="row gap8">
          <button className={'segbtn' + (tab === 'pick' ? ' segbtn--on' : '')} onClick={() => setTab('pick')}>选已有的</button>
          <button className={'segbtn' + (tab === 'new' ? ' segbtn--on' : '')} onClick={() => setTab('new')}>说一件新的</button>
        </div>
      }
    >
      {tab === 'pick' ? (
        pickable.length ? (
          <ul className="list">
            {pickable.map(t => (
              <li key={t.id}>
                <button className="pickrow" onClick={() => pick(t)} disabled={!gap}>
                  <span className="pickrow__title">{t.title}</span>
                  {t.estimate_min != null && <span className="meta num">{formatDuration(t.estimate_min)}</span>}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="手头还没有事" hint="切到「说一件新的」写一句就排进来，已有的事在「排一件事」里点一下也排得进。" />
        )
      ) : (
        <>
          <label className="field">
            <span className="field__label">这件事是什么</span>
            <input className="input" autoFocus value={q} placeholder="动词开头，如 复习概率论" onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') createAndPick(); }} />
          </label>
          <p className="meta">这段空着 {formatDuration(gapMin)}；先钉在 {toHM(gapWin.start)}，多久留到做完了记。</p>
          <button className="btn btn--primary" disabled={!q.trim() || !gap} onClick={() => void createAndPick()}>
            就排进 {toHM(gapWin.start)}
          </button>
        </>
      )}
    </Sheet>
  );
}
