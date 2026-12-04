/**
 * 今日页（PRD §5 首屏）：一屏只回答「这段时间打算怎么花、实际花了没」。
 * 轴不可降级（design P1/P2）：空白日也要把底图和空隙画出来，只换一条文案。
 */
import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronLeft, ChevronRight, ClipboardCheck, Clock, Flame, ListChecks, ListTodo, NotebookPen, Pause, Plus, Star } from 'lucide-react';
import { dayView, nextScheduledBlock, promoteSlot, startTimer, stopTimer, todayLedger, timerState, type DayBlock, type DayView, type ListRow } from '../db/day';
import { addDays, canReviewLedger, dayWord, formatDuration, localISODate, PLAN_AHEAD_DAYS, toHM } from '../core/date';
import { placeInWindow } from '../core/axis';
import { planTarget, windowFrom, type PlanTarget } from '../core/quicklog';
import { bucketLabel } from '../ui/TimeAxis';
import { TimeAxis } from '../ui/TimeAxis';
import { Ledger, Ribbon, ViewSwitch, type TodayMode } from '../ui/Ledger';
import { BlockSheet, GapSheet, QuickSheet } from '../ui/sheets';
import { ListTrack } from '../ui/ListTrack';
import { MissMark, PriorityMark, priorityRank } from '../ui/PlanPriority';
import { OpenLoops } from '../ui/OpenLoops';
import { DeadlineTasks } from '../ui/DeadlineTasks';
import type { LoopItem } from '../core/loops';
import { NudgeBar, ReminderCenter } from '../ui/ReminderCenter';
import { Sheet } from '../ui/sheet';
import { EmptyState, LoadError, Section, Skeleton } from '../ui/bits';
import { TaskPicker, type TaskSelection } from '../ui/TaskPicker';
import { Tour, markTourDismissed, tourDismissed } from '../ui/Tour';
import { toast, undoable } from '../ui/toast';
import { invalidate, runAction, useDayBook, useLive } from '../ui/live';
import { replaceRouteQuery, routeDate, routeQuery, useHash } from '../ui/route';
import { showSplitResult, useActions } from '../ui/actions';
import { planNewTask, planTask, saveDeadlineTask, splitAndPlan } from '../db/task';
import { readDayReport, recentMissCounts, settleDay } from '../db/diff';
import { all, count } from '../db/db';
import type { PlanPriority } from '../types';

const WHY: Record<string, string> = {
  low_trust: '还有没判定的计划，先不打分',
  no_plan: '这天还没排计划',
  no_record: '这天还没有实录',
};

/** 副标题只说这一天的身份，不复述日期：未来日能排计划、不能记账，这句话必须写在首屏，否则用户要试一遍才知道 */
function dayNote(v: DayView): string {
  // 过零点这段是产品口径，不是错误提示：账本日还没翻，日历已经翻页了（用户 11-26 的第一句疑问就在这）
  if (v.overnight && v.is_today) return ' · 已过零点，凌晨记的还归这本';
  if (v.overnight && v.is_future) return ' · 这本账到 ' + v.cut_hour + ' 点才开';
  if (v.is_today) return v.needs_recompute ? ' · 已结账，有改动待重算' : v.settled ? ' · 已结账' : '';
  return v.is_future ? ' · 可以先排计划' : v.needs_recompute ? ' · 有改动待重算' : ' · 可以补记或改判';
}

/** 今日视图偏好：和主题一样进 localStorage（UI 口味，不进备份，也不值得一次异步读） */
const VIEW_KEY = 'daydiff.todayView';
const readMode = (): TodayMode => {
  try { return localStorage.getItem(VIEW_KEY) === 'axis' ? 'axis' : 'ledger'; } catch { return 'ledger'; }
};

export function TodayPage() {
  const book = useDayBook(todayLedger);
  const calendarDate = useDayBook(localISODate);
  const hash = useHash();
  const query = routeQuery(hash);
  const chosen = routeDate(query.get('d'), book, addDays(book, PLAN_AHEAD_DAYS));
  const date = chosen.invalid ? book : chosen.value;
  const [reviewOpen, setReviewOpen] = useState(() => canReviewLedger(book));
  useEffect(() => {
    const refresh = () => setReviewOpen(canReviewLedger(book));
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [book]);
  const setDate = (day: string) => {
    const params = routeQuery(window.location.hash);
    if (day === todayLedger()) params.delete('d');
    else params.set('d', day);
    replaceRouteQuery('#/today', params);
  };
  const [quick, setQuick] = useState<{ start: number; end: number } | 'open' | null>(null);
  const [gap, setGap] = useState<{ start: number; end: number } | null>(null);
  const [block, setBlock] = useState<DayBlock | null>(null);
  const [more, setMore] = useState<DayBlock[]>([]);
  const [nudges, setNudges] = useState(false);
  const [mode, setMode] = useState<TodayMode>(readMode);
  const [picking, setPicking] = useState(false);
  const [deadlineEntry, setDeadlineEntry] = useState(false);
  const { data: view, ready, error } = useLive<DayView | null>(() => dayView(date), [date], null);
  const planFromNotification = query.get('plan');
  const focusFromNotification = query.has('focus');
  useEffect(() => {
    if (!ready || !view || view.date !== date || (!planFromNotification && !focusFromNotification)) return;
    const timed = planFromNotification ? view.blocks.find(row => row.slot?.id === planFromNotification) : undefined;
    if (timed) setBlock(timed);
    else {
      const target = (planFromNotification && document.getElementById('plan-' + planFromNotification)) ||
        document.getElementById('today-focus');
      target?.focus();
      target?.scrollIntoView({ block: 'start' });
    }
    const params = routeQuery(window.location.hash);
    params.delete('plan');
    params.delete('focus');
    replaceRouteQuery('#/today', params);
  }, [ready, view, date, planFromNotification, focusFromNotification]);
  const { data: activeTimer } = useLive(timerState, [], null);
  const { data: misses } = useLive(() => recentMissCounts(date), [date], new Map<string, number>());
  const [elapsed, setElapsed] = useState(0);
  const [settling, setSettling] = useState(false);
  const act = useActions(date);
  const isToday = date === book;
  // 提醒里的「去说清」开的是这一层（收集箱页删了），所以地址栏说了算
  const [vagueCnt, setVagueCnt] = useState(0);
  const pickFromLink = query.get('pick') === '1';
  const draftTitle = pickFromLink ? query.get('draft')?.trim() : '';
  const draftMinutes = Number(query.get('minutes'));
  useEffect(() => {
    if (pickFromLink && view?.editable && !view.settled) setPicking(true);
  }, [pickFromLink, view?.editable, view?.settled]);
  useEffect(() => {
    all('task').then(ts => setVagueCnt(ts.filter(t => t.state === 'vague' && !t.deadline_tracked).length));
  }, [view]);
  // 三步示例只在「这本账还没动过」的那一刻判一次：第一步做完库里就有数据了，再判就等于把自己撤走
  const tourJudged = useRef(false);
  const [tourOn, setTourOn] = useState(false);
  useEffect(() => {
    if (!ready || !view || tourJudged.current) return;
    tourJudged.current = true;
    void (async () => {
      const n = (await count('task')) + (await count('plan_slot')) + (await count('log_entry')) + (await count('routine'));
      setTourOn(n === 0 && !tourDismissed());
    })();
  }, [ready, view]);

  async function settleNow(): Promise<void> {
    setSettling(true);
    try {
      const r = await runAction(() => settleDay(date, { confirm: true }));
      const sc = r.result.metrics.score;
      toast(r.accountsBroken
        ? '已结账，去对账页核对合计'
        : '已结账：' + (sc == null ? WHY[r.result.metrics.score_gate] ?? '数据还不够'
          : '做成 ' + r.result.metrics.item_done_cnt + '/' + r.result.metrics.item_planned_cnt + ' 件，完成度 ' + sc + '%'));
    } catch {
      toast('这次没结到账，请再试一次');
    } finally {
      setSettling(false);
    }
  }

  /** 欠着的那件挪进今天的空隙；装不下就落进「没定时间的事」，不偷偷丢掉 */
  async function placeLoop(it: LoopItem): Promise<void> {
    const to = view?.settled ? addDays(book, 1) : book;
    const v = to === date ? view : await dayView(to);
    if (!v || !it.task_id) return;
    const land = placeInWindow(v.axis.draw_gaps, Math.max(v.axis.from_min, v.now_min ?? 0), it.min || null);
    const r = await runAction(() => planTask(it.task_id!, to, land
      ? { start_time: toHM(land.start), end_time: land.end == null ? null : toHM(land.end), minutes: land.end == null ? null : land.end - land.start }
      : {}));
    if (!r.ok || !r.revert) { toast('这件事没找着了'); return; }
    await undoable('已排到' + dayWord(to, book) + (land ? ' ' + toHM(land.start) : '的清单'), r.revert);
  }

  /** 拆小：拆完第一段立刻排进来，剩下的按日错开截止——只拆不排等于没拆 */
  async function splitLoop(it: LoopItem): Promise<void> {
    const to = view?.settled ? addDays(book, 1) : book;
    const v = to === date ? view : await dayView(to);
    if (!v || !it.task_id) return;
    // 拆与排是同一件事：撤销必须一起收（分开写会留下一格指向已删事务的计划）
    const est = Math.max(15, Math.min(v.axis.to_min - v.axis.from_min, 25));
    const land = placeInWindow(v.axis.draw_gaps, Math.max(v.axis.from_min, v.now_min ?? 0), est);
    try {
      const result = await splitAndPlan(it.task_id, to, land?.start ?? null, land && land.end != null ? land.end - land.start : null);
      if (!result) { toast('这件事当前无法拆分或排期'); return; }
      const first = result.slot?.start_time ? '第一段排在 ' + result.slot.start_time : '第一段已放入随时可做';
      await showSplitResult('已拆成 ' + result.kids.length + ' 段，' + first, result);
    } catch {
      toast('拆分未保存，请重试');
    }
  }

  const timerStart = activeTimer?.started_at;
  useEffect(() => {
    if (!timerStart) return;
    const tick = () => {
      const minutes = Math.max(0, Math.floor((Date.now() - new Date(timerStart).getTime()) / 60000));
      setElapsed(minutes);
      document.title = '计时 ' + formatDuration(minutes) + ' · DayDiff';
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => { window.clearInterval(id); document.title = 'DayDiff · 计划-实际对账本'; };
  }, [timerStart]);

  const switchMode = (m: TodayMode) => {
    setMode(m);
    try { localStorage.setItem(VIEW_KEY, m); } catch { /* 隐私模式写不进去，本次会话仍然生效 */ }
  };

  /**
   * 地址栏那句 pick=1 用完就得擦掉：留着它，下次再点同一条「去说清」不会触发 hashchange，
   * 弹层就再也打不开了（提醒与旧书签都走这个链接）。
   */
  function closePicker() {
    setPicking(false);
    setDeadlineEntry(false);
    const params = routeQuery(window.location.hash);
    if (!params.has('pick')) return;
    params.delete('pick');
    params.delete('draft');
    params.delete('minutes');
    replaceRouteQuery('#/today', params);
  }

  async function stopAndLog() {
    const r = await runAction(stopTimer);
    if (r) await undoable('计时入账 ' + formatDuration(r.minutes) + ' · ' + r.log.date, r.revert);
  }

  // design §8：T/N/←→ 只是加速键，按钮入口都在本页；守卫在 App 的唯一 handler 里
  useEffect(() => {
    const ahead = date > todayLedger();
    const onTimer = async () => {
      const st = await timerState();
      if (st) {
        await stopAndLog();
        return;
      }
      if (date !== todayLedger()) { toast('回到当前账本开始计时'); return; }
      // 开始这一半靠焦点：design §12 补 8 拍的就是「焦点环停在时间块上按 T」；底图与空隙没有 slot，不计时
      const slotId = (document.activeElement as HTMLElement | null)?.dataset?.slot;
      if (!slotId) { toast('先把焦点走到一格计划上（Tab 到时间块），再按 T 开始计时'); return; }
      const started = await runAction(() => startTimer(slotId));
      if (started) toast('开始计时：' + started.title + '，再按 T 停止入账');
    };
    const onNew = () => {
      if (ahead) { toast('这天的账还没开，可以先排计划'); return; }
      setQuick('open');
    };
    const onDay = (e: Event) => {
      const n = addDays(date, (e as CustomEvent<number>).detail);
      if (n <= addDays(todayLedger(), PLAN_AHEAD_DAYS)) setDate(n);
    };
    window.addEventListener('dd:timer', onTimer);
    window.addEventListener('dd:new', onNew);
    window.addEventListener('dd:day', onDay);
    return () => {
      window.removeEventListener('dd:timer', onTimer);
      window.removeEventListener('dd:new', onNew);
      window.removeEventListener('dd:day', onDay);
    };
  }, [date]);

  if (error) return <div className="page"><LoadError retry={invalidate} /></div>;
  if (!ready || !view) {
    return <div className="page"><h1 className="page-title">正在读这天的账</h1><Skeleton rows={6} /></div>;
  }

  const m = view.metrics;
  const dateLabel = Number(date.slice(5, 7)) + '月' + Number(date.slice(8)) + '日';
  const showReview = !view.is_future && (!isToday || reviewOpen);
  const next = activeTimer ? null : nextStepOf(view, showReview);
  const NextIcon = next?.key === 'plan' ? Plus : next?.key === 'settle' ? ClipboardCheck : ListChecks;
  const canPlan = view.editable && !view.settled;
  const showTour = tourOn && view.is_today && !view.settled && !activeTimer;
  const blankGuide = showTour && !view.blocks.length && !view.timeless.length && !view.list_rows.length;
  const showDock = !!activeTimer || !blankGuide;
  const untimed = view.list_rows.filter(r => r.slot.start_time == null);
  const anchored = view.list_rows.filter(r => r.slot.start_time != null);
  const focusPlans = [
    ...view.list_rows.map(row => ({ slot: row.slot, title: row.task?.title ?? row.item?.title ?? '没绑事务的时段', item: row.item, block: null })),
    ...view.blocks.flatMap(block => block.kind === 'plan' && block.slot
      ? [{ slot: block.slot, title: block.title, item: block.item, block }] : []),
  ].map(row => ({ ...row, missed: misses.get(row.slot.task_id ?? '') ?? 0 }))
    .filter(row => (priorityRank(row.slot) < 2 || row.missed >= 2) &&
      (!row.item || ['unknown', 'partial', 'missed'].includes(row.item.bucket)))
    .sort((a, b) => priorityRank(a.slot) - priorityRank(b.slot) || b.missed - a.missed ||
      (a.slot.start_time ?? '99:99').localeCompare(b.slot.start_time ?? '99:99'));
  const upcoming = activeTimer ? undefined : nextScheduledBlock(view);
  const listFirst = !view.blocks.some(b => b.kind === 'plan' || b.kind === 'baseline');
  const anytime = (untimed.length > 0 || anchored.length > 0) && <>
    {untimed.length > 0 && <Section title="随时可做" icon={ListTodo} right={<span className="meta">{untimed.length} 件</span>}>
      <ListTrack rows={untimed} date={date} settled={view.settled} misses={misses} onPromote={row => void promote(row, view.axis)} />
    </Section>}
    {anchored.length > 0 && <Section title="只定了开始时间" icon={Clock} right={<span className="meta">{anchored.length} 件</span>}>
      <ListTrack rows={anchored} date={date} settled={view.settled} misses={misses} onPromote={row => void promote(row, view.axis)} />
    </Section>}
  </>;

  async function schedule(task: TaskSelection, target?: PlanTarget, refreshGaps = false, priority?: PlanPriority) {
    const to = target?.date ?? date;
    if (to < book || to > addDays(book, PLAN_AHEAD_DAYS) || (await readDayReport(to))?.confirmed_at) {
      return { ok: false, reason: 'closed' } as const;
    }
    const from = windowFrom(target?.due_hint);
    const day = !target?.start_time && from != null ? (refreshGaps || to !== date ? await dayView(to) : view) : null;
    const land = day && from != null ? placeInWindow(day.axis.draw_gaps, from, target?.minutes ?? null) : null;
    const slot = {
      priority,
      start_time: target?.start_time ?? (land ? toHM(land.start) : null),
      end_time: target?.end_time ?? (land?.end != null ? toHM(land.end) : null),
      minutes: target?.minutes ?? null,
      due_hint: target?.due_hint ?? null,
    };
    const opts = { due_date: target?.due_date };
    return 'id' in task ? planTask(task.id, to, slot, opts) : planNewTask(task, to, slot, opts);
  }

  return (
    <div className={'page today-page' + (showDock ? ' page--dock' : '')}>
      <header className="today-heading">
        <button className="iconbtn" type="button" aria-label="前一天" onClick={() => setDate(addDays(date, -1))}><ChevronLeft size={18} /></button>
        <div className="today-heading__center">
          <h1 className="page-title">{view.label} <span aria-hidden="true">·</span> <span className="num">{dateLabel}</span></h1>
          <p className="meta" aria-live="polite">
            {view.is_future ? '可以先排计划' : m.score != null
              ? '做成 ' + m.item_done_cnt + '/' + m.item_planned_cnt + ' 件 · 完成度 ' + m.score + '%'
              : WHY[m.score_gate] ?? '数据还不够'}
            {(!view.is_future || view.overnight) && dayNote(view)}
          </p>
        </div>
        <button className="iconbtn" type="button" aria-label="后一天" disabled={date >= addDays(todayLedger(), PLAN_AHEAD_DAYS)} onClick={() => setDate(addDays(date, 1))}><ChevronRight size={18} /></button>
        {!isToday && <button className="btn btn--sm btn--text today-heading__return" type="button" onClick={() => setDate(book)}>回到{dayWord(book, book)}</button>}
      </header>

      {chosen.invalid && <p className="meta" role="status">链接里的日期不可用，已打开当前账本。</p>}

      {next && !showTour && (
        <div className="card next">
          <span className="icon-tile next__icon"><NextIcon size={19} aria-hidden="true" /></span>
          <div className="col gap0 grow">
            <span className="card-title">{next.title}</span>
            <span className="meta">{next.hint}</span>
          </div>
          <button
            className="btn btn--primary"
            disabled={settling}
            onClick={async () => {
              if (next.key === 'plan') { setPicking(true); return; }
              if (next.key === 'judge') { window.location.hash = '#/reconcile?d=' + date; return; }
              await settleNow();
            }}
          >
            {next.cta}
          </button>
        </div>
      )}

      {showTour && (
        <Tour
          view={view}
          canReview={showReview}
          onPlan={() => setPicking(true)}
          onQuick={() => setQuick('open')}
          onSettle={() => { window.location.hash = '#/reconcile?d=' + date; markTourDismissed(); setTourOn(false); }}
          onDismiss={() => { markTourDismissed(); setTourOn(false); }}
        />
      )}

      <NudgeBar date={date} showDayClose={showReview} onOpen={() => setNudges(true)} />

      {activeTimer && (
        <div className="card row spread timing">
          <div className="col gap0">
            <span className="card-title task-title">{activeTimer.title}</span>
            <span className="meta num">已 {formatDuration(elapsed)}　正在计时</span>
          </div>
        </div>
      )}

      {isToday && <DeadlineTasks calendarDate={calendarDate} onCreate={() => setDeadlineEntry(true)}
        onPlan={canPlan ? async task => {
          const result = await schedule({ id: task.id });
          if (!result.ok || !result.revert) {
            toast(result.reason === 'duplicate' ? '这件事已经排在今天的清单' : '这次无法排进今天的清单');
            return;
          }
          await undoable('已排进今天的清单', result.revert);
        } : undefined} />}

      {!view.settled && focusPlans.length > 0 && <Section title="重点事项">
        <ul className="list focus-plans" id="today-focus" tabIndex={-1}>{focusPlans.map(row => <li key={row.slot.id}>
          <button type="button" className="focus-plan" data-priority={row.slot.priority} onClick={() => {
            if (row.block) { setBlock(row.block); return; }
            const entry = document.getElementById('plan-' + row.slot.id);
            entry?.focus();
            entry?.scrollIntoView({ block: 'nearest' });
          }}>
            <span className="icon-tile" data-tone={row.slot.priority === 'must' || row.missed >= 2 ? 'urgent' : 'info'}>
              {row.slot.priority === 'must' || row.missed >= 2 ? <Flame size={18} aria-hidden="true" /> : <Star size={18} aria-hidden="true" />}
            </span>
            <span className="focus-plan__text">
              <strong className="task-title">{row.title}</strong>
              <span className="meta num">{row.slot.start_time
                ? <><Clock size={12} aria-hidden="true" /> {row.slot.start_time}</> : '这天可做'}</span>
            </span>
            <span className="focus-plan__marks">
              <PriorityMark priority={row.slot.priority} />
              <MissMark count={row.missed} />
            </span>
          </button>
        </li>)}</ul>
      </Section>}

      {upcoming && <Section title="接下来" icon={Clock}>
        <button type="button" className="card routine-entry" onClick={() => setBlock(upcoming)}>
          <span className="routine-entry__next num">{toHM(upcoming.start)}</span>
          <span className="task-title">{upcoming.title}</span>
        </button>
      </Section>}

      {!blankGuide && <>
      {listFirst && anytime}
      {view.blocks.length > 0 && <Ribbon view={view} />}

      {!view.is_future && (m.actual_min > 0 || m.item_done_cnt > 0) && (
        <p className="meta today-recorded">已经记下{m.item_done_cnt > 0 ? ' · 做成 ' + m.item_done_cnt + ' 件' : ''}
          {m.actual_min > 0 ? ' · 实际记录 ' + formatDuration(m.actual_min) : ''}</p>
      )}

      <Section
        icon={mode === 'ledger' ? BookOpen : Clock}
        title={mode === 'ledger' ? (view.is_future ? '当天安排' : '计划和实际') : '时间轴'}
        right={(
          <span className="row gap8">
            <ViewSwitch mode={mode} onChange={switchMode} />
            <span className="meta num">可计划 {formatDuration(view.capacity_min)} · 计划 {formatDuration(view.planned_min)}</span>
          </span>
        )}
      >
        {mode === 'ledger' ? (
          <Ledger
            view={view}
            onGap={(start, end) => (canPlan ? setGap({ start, end }) : toast('这天的计划已锁定'))}
            onBlock={setBlock}
          />
        ) : (
          <TimeAxis
            view={view}
            onGap={(start, end) => (canPlan ? setGap({ start, end }) : toast('这天的计划已锁定'))}
            onBlock={setBlock}
            onMore={(_m, list) => setMore(list)}
          />
        )}
        {view.capacity_capped && view.planned_min >= view.capacity_min && (
          <p className="meta">已排到「每天计划上限」{formatDuration(view.capacity_min)}，再加就超了 —— 上限在设置页改。</p>
        )}
        {view.load != null && view.load > 1.2 && (
          <p className="meta warn-line">
            计划排到可计划时间的 {Math.round(view.load * 100)}%，多半做不完——砍一块，或把「没定时间」那几件挪到明天。
          </p>
        )}
        {!view.blocks.length && mode === 'axis' && canPlan && (
          <EmptyState
            title="这天还没有定时安排"
            hint="可以排一件事，或在「日常」里添加固定日程。"
            action={<button className="btn btn--sm" onClick={() => setPicking(true)}>排第一件事</button>}
          />
        )}
      </Section>

      {!listFirst && anytime}
      </>}

      {isToday && <OpenLoops book={book} misses={misses} scheduleDate={canPlan ? book : addDays(book, 1)}
        onPlace={it => void placeLoop(it)} onSplit={it => void splitLoop(it)} />}

      {canPlan && vagueCnt > 0 && (
        <button className="btn btn--quiet" type="button" onClick={() => setPicking(true)}>
          还有 {vagueCnt} 件只写了一句话，点开就排得进去
        </button>
      )}

      {showDock && <div className="action-dock today-dock" role="group" aria-label="今日操作">
        {activeTimer ? <>
          {!view.is_future && <button className="btn" onClick={() => setQuick('open')}><NotebookPen size={15} aria-hidden="true" />记一笔</button>}
          <button className="btn btn--primary" onClick={() => void stopAndLog()}><Pause size={15} aria-hidden="true" />停止并入账</button>
        </> : <>
          {canPlan && <button className={view.is_future ? 'btn btn--primary' : 'btn'} onClick={() => setPicking(true)}>
            <Plus size={15} aria-hidden="true" />排一件</button>}
          {!view.is_future && <button className="btn btn--primary" onClick={() => setQuick('open')}>
            <NotebookPen size={15} aria-hidden="true" />记一笔</button>}
          {showReview && <a className="btn" href={'#/reconcile?d=' + date}>查看对账</a>}
        </>}
      </div>}

      <QuickSheet
        open={quick !== null}
        date={date}
        preset={quick && quick !== 'open' ? quick : null}
        onClose={() => setQuick(null)}
      />
      <GapSheet open={!!gap && canPlan} date={date} gap={gap} onClose={() => setGap(null)} />
      <BlockSheet open={!!block} block={block ? view.blocks.find(row => row.id === block.id) ?? block : null} date={date} cutHour={view.cut_hour} running={!!activeTimer} settled={view.settled} onClose={() => setBlock(null)} />
      <ReminderCenter open={nudges} date={date} showDayClose={showReview} run={act} onClose={() => setNudges(false)} />
      <Sheet open={more.length > 0} title="这段时间挤不下了" hint="画不下的收在这里。" onClose={() => setMore([])}>
        <ul className="list">
          {more.map(b => (
            <li key={b.id} className="row spread">
              <span className="task-title grow">{b.title}</span>
              <span className="meta num">{formatDuration(b.end - b.start)}{b.item ? ' · ' + bucketLabel(b.item.bucket) : ''}</span>
            </li>
          ))}
        </ul>
      </Sheet>
      <TaskPicker
        open={picking && canPlan || deadlineEntry}
        date={date}
        calendarDate={calendarDate}
        canPlan={canPlan}
        startWithDeadline={deadlineEntry}
        draftTitle={draftTitle || undefined}
        draftMinutes={Number.isInteger(draftMinutes) && draftMinutes > 0 && draftMinutes <= 1440 ? draftMinutes : undefined}
        gaps={view.axis.draw_gaps}
        onBatch={async (lines, priority) => {
          const rejected: string[] = [];
          const undo: (() => Promise<void>)[] = [];
          for (const one of lines) {
            try {
              const target = planTarget(one, date, calendarDate);
              const task = { title: target?.title ?? one };
              if (target?.deadline_only && target.due_date) {
                const result = await runAction(() => saveDeadlineTask(task, target.due_date!));
                if (result) undo.push(result.revert);
                else rejected.push(one);
              } else {
                const result = await schedule(task, target ?? undefined, true, priority);
                if (result.ok && result.revert) undo.push(result.revert);
                else rejected.push(one);
              }
            } catch {
              rejected.push(one);
            }
          }
          const msg = '已保存 ' + undo.length + ' 件' + (rejected.length ? '，' + rejected.length + ' 件未保存，已保留原文' : '');
          if (undo.length) await undoable(msg, async () => {
            for (const revert of [...undo].reverse()) await revert();
          });
          else toast(msg);
          return { added: undo.length, rejected };
        }}
        onClose={closePicker}
        onDeadline={async (task, due) => {
          const result = await runAction(() => saveDeadlineTask(task, due));
          if (!result) { toast('截止日已设置，或事项已经移除'); return; }
          closePicker();
          await undoable('已保存截止事项 · ' + due, result.revert);
        }}
        onPick={async (task, target, priority) => {
          const r = await schedule(task, target, false, priority);
          if (!r.ok) {
            toast(r.reason === 'closed' ? '这个日期不能再排计划，请选当前账本或之后的日期'
              : r.reason === 'duplicate' ? '这件事已经排在这一天的同一时段'
                : '这件事已不在列表里，请重新选择');
            return;
          }
          closePicker();
          const { date: to, start_time: at, end_time: till } = r.slot!;
          await undoable(
            '已排进' + dayWord(to, book) + (at
              ? ' ' + at + (till ? '–' + till : ' 起')
              : '的不定段时间'),
            r.revert!);
        }}
      />
    </div>
  );
}

/**
 * 清单轨的「排进时段」要说做到哪就做到哪：挑第一个装得下的空隙落进去，动完给撤销。
 * 塞不下时不硬排——宁可让用户先腾一格，也不要底图上多出一块压着别的事的格子。
 */
async function promote(row: ListRow, axis: DayView['axis']): Promise<void> {
  const need = row.slot.minutes ?? 25;
  const gap = axis.draw_gaps.find(g => g.min >= need);
  if (!gap) { toast(dayWord(row.slot.date, todayLedger()) + '没有装得下 ' + formatDuration(need) + ' 的空隙：先腾一格，或挪到别天'); return; }
  const revert = await runAction(() => promoteSlot(row.slot.id, gap.start, need));
  await undoable('已排进 ' + toHM(gap.start) + ' 的时段', revert);
}

interface NextStep { key: 'plan' | 'judge' | 'settle'; title: string; hint: string; cta: string }

/**
 * 首屏只给一个主动作：把「现在最该做的那一步」点名，按钮就在旁边。
 * 三个并列按钮（记一笔 / 排一件事 / 去结账）留着当副动作——顺序状态机替第一次进来的人决定先看哪个。
 */
function nextStepOf(v: DayView, showReview: boolean): NextStep | null {
  if (v.timer) return null;                       // 计时中：卡片上那颗「停止并入账」就是主动作
  const planned = v.blocks.some(b => b.kind === 'plan') || v.list_rows.length > 0;
  if (showReview && v.needs_recompute) return { key: 'judge', title: '这天的账有新改动', hint: '重算后报告会更新。', cta: '去对账' };
  if (!v.editable) {
    return v.unknown_cnt > 0
      ? { key: 'judge', title: '这天还有 ' + v.unknown_cnt + ' 条没判定', hint: '历史日的时间不能改，但判定可以补。', cta: '去判定' }
      : null;
  }
  // 未来日只走到「排好」这一步：判定和结账是那天过完以后的事，在这里催了也做不了
  if (v.is_future) {
    return planned ? null : { key: 'plan', title: '给' + v.label + '排一件事', hint: '提前排好，到了再对账。', cta: '排第一件事' };
  }
  if (v.settled) return null;
  if (!planned && v.metrics.actual_min === 0) return { key: 'plan', title: '今天还没排事', hint: '写下今天要做的一件事。', cta: '排第一件事' };
  if (!showReview) return null;
  if (v.unknown_cnt > 0) return { key: 'judge', title: '还有 ' + v.unknown_cnt + ' 件待确认', hint: '在对账里核对今天的计划。', cta: '去对账' };
  if (!v.settled) return { key: 'settle', title: '今天的账还开着', hint: '结账后这天的数就定下来了。', cta: '结这天的账' };
  return null;
}
