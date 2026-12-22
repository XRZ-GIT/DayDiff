import { lazy, Suspense, useMemo, useRef, useState } from 'react';
import { BarChart3, BellOff, CalendarDays, ChevronLeft, ChevronRight, Clock, Lightbulb, RefreshCw, Search, Sparkles } from 'lucide-react';
import { addDays, addMonths, bucketStartFor, diffDays, formatDuration, localISODate } from '../core/date';
import { fp, normalize } from '../core/normalize';
import { bucketCounts, planActualByCount } from '../core/charts';
import { MIN_DAYS } from '../core/detect';
import { TRUST_GATE } from '../core/reconcile';
import type { Scope } from '../types';
import { todayLedger } from '../db/day';
import { weekStartsOnMonday } from '../db/db';
import { recomputeConfirmedDays } from '../db/diff';
import { windowData, windowFor } from '../db/insight';
import { suggestReportReview } from '../db/llm';
import { chartWindow, collectPeriod, comparePeriods, periodColumns, reportYears, silenceWeekInsights, silenceWorried, weekRangeLabel, windowItems } from '../db/report';
import { DONE_RESULTS, loadReportActivity, type ActivityPattern, type ActivityRow, type RoutinePeriod } from '../db/reportActivity';
import { applySmartGroups, loadReportFocus, makeGoals, riskReason, risksByGoal, smartReportInput, type ReportRisk } from '../db/reportFocus';
import { discover, weekScenes } from '../db/reportMoments';
import { WeeklyStory } from '../ui/WeeklyStory';
import { useActions } from '../ui/actions';
import { LoadError, Section, Skeleton } from '../ui/bits';
import { HourHeat, PlanActualChart, ScoreRing } from '../ui/Charts';
import { InsightCard } from '../ui/InsightCard';
import { invalidate, runAction, useDayBook, useLive } from '../ui/live';
import { useModelAvailable, useModelSuggestion } from '../ui/modelSuggestion';
import { ledgerLink, ReportDraft, ReportGroupEditor, ReportRecords, ReportSearch } from '../ui/ReportTools';
import { ReportGoalIndex, ReportOverview, reviewDraftDate, reviewLink, riskLink } from '../ui/ReportOverview';
import { setSmartReportEnabled, smartReportEnabled, useSmartReport } from '../ui/smartReport';
import { replaceRouteQuery, routeDate, routeQuery, useHash } from '../ui/route';
import { cardLines, exportCard } from '../ui/shareCard';
import { Sheet } from '../ui/sheet';
import { toast } from '../ui/toast';

const ReportConstraints = lazy(() => import('../ui/Constraints').then(m => ({ default: m.ReportConstraints })));

const SCOPE_LABEL: Record<Scope, string> = { day: '日', week: '周', month: '月', year: '年' };
const UNITS: Record<Scope, string> = { day: '天', week: '周', month: '月', year: '年' };
const PREVIOUS: Record<Scope, string> = { day: '昨天', week: '上周', month: '上个月', year: '上一年' };
const SCOPES: Scope[] = ['day', 'week', 'month', 'year'];
type Panel = { kind: 'rows'; title: string; rows: ActivityRow[]; description?: string }
  | { kind: 'days'; from: string; to: string }
  | { kind: 'routine'; value: RoutinePeriod }
  | { kind: 'search' | 'review' | 'draft' | 'risks' }
  | { kind: 'risk-evidence'; risk: ReportRisk };

function periodTitle(scope: Scope, start: string, end: string): string {
  if (scope === 'day') return start;
  if (scope === 'year') return start.slice(0, 4) + ' 年';
  if (scope === 'month') return start.slice(0, 7).replace('-', '/');
  return weekRangeLabel(start, end);
}

function periodShift(scope: Scope, ref: string, by: number) {
  if (scope === 'month' || scope === 'year') return addMonths(ref, by * (scope === 'year' ? 12 : 1));
  return addDays(ref, by * (scope === 'week' ? 7 : 1));
}

function PeriodPicker({ scope, ref, end, picked, book, years, monday, change }: {
  scope: Scope; ref: string; end: string; picked: string; book: string; years: string[]; monday: boolean;
  change: (date: string, scope?: Scope) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const unit = UNITS[scope];
  const value = scope === 'month' ? ref.slice(0, 7) : scope === 'week' ? picked : ref;
  return <>
    <div className="seg report-scope" role="group" aria-label="按日、周、月还是年看">
      {SCOPES.map(s => <button key={s} type="button" aria-pressed={scope === s} onClick={() => change(picked, s)}>{SCOPE_LABEL[s]}</button>)}
    </div>
    <div className="report-period">
      <button className="iconbtn" type="button" aria-label={'上一' + unit} onClick={() => change(periodShift(scope, ref, -1))}><ChevronLeft size={18} /></button>
      <div className="report-period__date">
        <span className="report-period__label num" aria-hidden="true">{periodTitle(scope, ref, end)} <CalendarDays size={14} /></span>
        {scope === 'year' ? <select aria-label="选一年" value={ref.slice(0, 4)} onChange={event => change(event.target.value + '-01-01')}>
          {[...new Set([...years, ref.slice(0, 4)])].sort((a, b) => b.localeCompare(a))
            .map(year => <option key={year} value={year}>{year} 年</option>)}
        </select> : <input ref={input} type={scope === 'month' ? 'month' : 'date'} value={value}
          aria-label={'选一' + unit} max={scope === 'month' ? book.slice(0, 7) : book}
          onClick={() => { try { input.current?.showPicker?.(); } catch { /* WebView opens its native control. */ } }}
          onChange={event => { if (event.target.value) change(event.target.value + (scope === 'month' ? '-01' : '')); }} />}
      </div>
      <button className="iconbtn" type="button" aria-label={'下一' + unit} disabled={ref >= bucketStartFor(scope, book, monday)}
        onClick={() => change(periodShift(scope, ref, 1))}><ChevronRight size={18} /></button>
    </div>
    {ref < bucketStartFor(scope, book, monday) && <button className="btn btn--sm btn--quiet report-today" type="button" onClick={() => change(book)}>回到这{unit}</button>}
  </>;
}

const countDays = (start: string, end: string) => Math.max(0, diffDays(start, end) + 1);
const rowsByDate = (a: ActivityRow, b: ActivityRow) => b.date.localeCompare(a.date);
const RHYTHMS: { key: ActivityPattern['rhythm']; label: string }[] = [
  { key: 'frequent', label: '常发事务' }, { key: 'rare', label: '本期少见' }, { key: 'periodic', label: '可能有周期' }, { key: 'undecided', label: '其他已记录事务' },
];

function RhythmDetails({ label, items, select }: { label: string; items: ActivityPattern[]; select: (item: ActivityPattern) => void }) {
  const [limit, setLimit] = useState(8);
  return <details className="report-subsection">
    <summary>{label} · {items.length} 种事务</summary>
    <ul className="list">
      {items.slice(0, limit).map(item => <li className="report-entry" key={item.title}>
        <button className="report-row" type="button" onClick={() => select(item)}>
          <span className="task-title">{item.title}</span>
          <span className="meta num">
            {item.rhythm === 'rare' ? '本期只记到 ' + item.occurrences + ' 次' : '本期 ' + item.days + ' 天 / ' + item.occurrences + ' 次'}
            {' · 共 ' + formatDuration(item.minutes)}
            {item.typical != null && ' · 单次中位数 ' + formatDuration(item.typical)}
            {' · 计划外 ' + item.unplanned + ' 次'}
          </span>
        </button>
        {item.cycle && <>
          <span className="meta">近期可能{item.cycle.everyWeeks === 2 ? '隔周' : '每周'}发生 · 最近一次 {item.cycle.lastDate}</span>
          <a className="btn btn--sm" href={'#/routine?' + new URLSearchParams({
            new: item.title, weekday: String(item.cycle.weekday), interval: String(item.cycle.everyWeeks), last: item.cycle.lastDate,
            ...(item.cycle.start && item.cycle.minutes && item.cycle.minutes < 1440 ? { start: item.cycle.start, minutes: String(Math.round(item.cycle.minutes)) } : {}),
          }).toString()}>按这个规律建日常</a>
        </>}
      </li>)}
    </ul>
    {items.length > limit && <button className="btn btn--sm" type="button" onClick={() => setLimit(value => value + 8)}>再看 8 条</button>}
  </details>;
}

export function ReportPage() {
  const book = useDayBook(todayLedger);
  const { data: monday, error: weekError } = useLive(weekStartsOnMonday, [], null);
  const query = routeQuery(useHash());
  const scope = SCOPES.find(s => s === query.get('scope')) ?? 'week';
  const picked = routeDate(query.get('d'), book, book);
  const ref = bucketStartFor(scope, picked.value, monday ?? true);
  const { start, end } = windowFor(scope, ref, undefined, monday ?? true);
  const to = end > book ? book : end;
  const periodKey = scope + ':' + start;
  const action = useActions(ref);
  const [selection, setSelection] = useState<{ key: string; panel: Panel } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [smartEnabled, setSmartEnabled] = useState(smartReportEnabled);
  const [detailPeriod, setDetailPeriod] = useState<string | null>(null);
  const detailsOpen = detailPeriod === periodKey;
  const panel = selection?.key === periodKey ? selection.panel : null;
  const modelAvailable = useModelAvailable(true);
  const { data, ready, error } = useLive(async () => {
    if (monday == null) return null;
    const [wd, rows, years] = await Promise.all([
      windowData(scope, start, to), windowItems(start, to),
      scope === 'year' ? reportYears(book) : Promise.resolve([]),
    ]);
    const [activity, focus] = await Promise.all([
      loadReportActivity(rows, start, to, wd.settled_dates, book), loadReportFocus(start, end, book, rows),
    ]);
    const reviews = wd.changed_dates.length || wd.settled_days < MIN_DAYS[scope] ? [] : activity.reviews;
    const goals = makeGoals(activity.groups, activity.groupNames, activity.separateTitles, focus.taskMap, focus.plans);
    const input = smartReportInput(goals, focus.risks, reviews);
    const evidenceKey = JSON.stringify([periodKey, fp(rows), fp([...activity.groupNames]), fp([...activity.separateTitles]),
      fp(focus.risks.map(({ id, date, due, missed, shifted, partial }) => [id, date, due, missed, shifted, partial]))]);
    return { wd, rows, activity, years, reviews, goals, focus, input, evidenceKey };
  }, [periodKey, book, monday], null);
  const { data: detail, error: detailError } = useLive(async () => {
    if (!detailsOpen) return null;
    const [built, chart, comparison] = await Promise.all([
      collectPeriod(scope, ref), chartWindow(start, to, scope !== 'year'), comparePeriods(scope, start, end, book),
    ]);
    return { trend: built.trend, insights: built.insights, chart, comparison };
  }, [periodKey, book, detailsOpen], null);
  const { value: smart, status: smartStatus, retry: retrySmart } = useSmartReport(
    smartEnabled && !!data && !data.wd.changed_dates.length,
    data?.input, data?.evidenceKey ?? '',
  );
  const goals = useMemo(() => data ? applySmartGroups(data.goals, data.input, smart) : [], [data, smart]);
  const discovery = useMemo(() => !data || scope === 'day' ? null : discover(data.rows, goals, data.focus.plans, {
    settled: data.wd.settled_days, minimum: MIN_DAYS[scope], changed: !!data.wd.changed_dates.length, trust: data.wd.stat.record_trust,
  }), [data, goals, scope]);
  const scenes = useMemo(() => data && scope === 'week' && !data.wd.changed_dates.length
    ? weekScenes(goals, data.activity.achievements, data.wd.settled_dates) : [], [data, goals, scope]);
  const reviewKey = panel?.kind === 'review' && data?.reviews.length ? JSON.stringify([periodKey, data.reviews.map(item => item.text)]) : '';
  const { reply: review, ask } = useModelSuggestion<number>(reviewKey);

  function close() { setSelection(null); setEditing(null); }
  function open(value: Panel) { setEditing(null); setSelection({ key: periodKey, panel: value }); }
  function change(date: string, selected: Scope = scope) {
    close();
    replaceRouteQuery('#/report', new URLSearchParams({ scope: selected, d: date }));
  }
  async function rebuild() {
    if (rebuilding) return;
    setRebuilding(true);
    try {
      const count = await runAction(() => recomputeConfirmedDays(start, end, book));
      toast(count ? '已重算 ' + count + ' 天，报告已更新' : '这段账已经是最新的');
    } catch {
      invalidate();
      toast('报告重算没有完成，请再试一次');
    } finally { setRebuilding(false); }
  }

  if (error || weekError) return <div className="page"><LoadError retry={invalidate} /></div>;
  if (!ready || !data) return <div className="page"><h1 className="page-title">报告</h1><Skeleton rows={8} /></div>;
  const { wd, rows, activity, reviews, focus, goals: localGoals, input } = data;
  const { chart, comparison, trend, insights } = detail ?? {};
  const { stat, settled_days: settledDays } = wd;
  const days = countDays(start, to);
  const changed = wd.changed_dates.length;
  const progressed = changed ? [] : goals.filter(goal => goal.done > 0);
  const smartKey = smart?.highlight == null ? '' : input.goals[smart.highlight - 1]?.key ?? '';
  const highlightedRows = new Set(localGoals.find(local => local.id === smartKey)?.rows);
  const suggestedGoal = progressed.find(goal => goal.id === smartKey || goal.rows.some(row => highlightedRows.has(row)));
  const goal = progressed[0]?.mustDone || progressed[0]?.recovered ? progressed[0] : suggestedGoal ?? progressed[0];
  const risks = focus.risks;
  const wall = localISODate();
  const follow = start<=book && end>=book ? [...focus.taskMap.values()].filter(t=>t.hold && !t.deadline_completed_on &&
    (t.hold.follow && t.hold.follow<=wall || t.due_date && t.due_date<=addDays(wall,3))) : [];
  const topRisk = risks[0];
  const sharedBlocker = smart?.blocker?.ids.includes(1) ? smart.blocker.label : '';
  const preferred = reviews[(smart?.review ?? 1) - 1];
  const next = [preferred, ...reviews].find(choice => choice && (!topRisk || choice.existing?.taskId !== topRisk.id));
  const nextDate = reviewDraftDate(scope, end, book);
  const nextWeek = scope === 'week' && book <= end;
  const goalRisks = detailsOpen ? risksByGoal(goals, risks, activity.groupNames, activity.separateTitles, focus.taskMap) : new Map<string, ReportRisk[]>();
  const reviseDate = wd.changed_dates[0] ?? (scope === 'day' ? ref : wd.settled_dates.at(-1) ?? to);
  const unknown = rows.filter(row => row.bucket === 'unknown');
  const unplanned = rows.filter(row => row.bucket === 'unplanned');
  const completed = rows.filter(row => DONE_RESULTS.includes(row.bucket)).sort(rowsByDate);
  const segs = bucketCounts({ done: stat.item_done_cnt, unknown: wd.unknown_planned,
    partial: rows.filter(row => row.work && row.bucket === 'partial').length,
    missed: rows.filter(row => row.work && row.bucket === 'missed').length,
    dropped: rows.filter(row => row.work && row.bucket === 'dropped').length });
  const series = chart && planActualByCount(periodColumns(scope, chart.days, monday ?? true));
  const current = comparison?.current, previous = comparison?.previous;
  const canCompare = !changed && current && previous && current.rate != null && previous.rate != null
    && current.settled >= MIN_DAYS[scope] && previous.settled >= MIN_DAYS[scope];
  const delta = canCompare ? Math.round((current.rate! - previous.rate!) * 100) : null;
  const comparisonLabel = PREVIOUS[scope] + (comparison?.partial ? '同期' : '');
  const why = changed ? '有改动待更新'
    : !settledDays ? '结账后显示完成度'
      : !stat.item_planned_cnt ? '已结账的记录里没有计入完成度的计划'
        : stat.record_trust != null && stat.record_trust < TRUST_GATE ? '还有较多计划待确认'
          : '需要已确认的计划或实录';
  const selectedReview = review?.status === 'ready' ? reviews[review.value] : null;
  const selectedAction = selectedReview && reviewLink(selectedReview, nextDate, book, focus.bookSettled, risks);
  const draftFacts = [
    ...(settledDays ? [{ id: 'coverage', text: periodTitle(scope, start, end) + '已结账 ' + settledDays + '/' + days + ' 天，做成 ' + stat.item_done_cnt + '/' + stat.item_planned_cnt + ' 件。' }] : []),
    ...(delta == null ? [] : [{ id: 'change', text: delta ? '完成度比' + comparisonLabel + (delta > 0 ? '高 ' : '低 ') + Math.abs(delta) + ' 个百分点。' : '完成度和' + comparisonLabel + '持平。' }]),
    ...(reviews[0] ? [{ id: 'next-suggestion', text: reviews[0].text }] : []),
    ...completed.map((row, index) => ({ id: 'done-' + index, text: '做成「' + row.title + '」 · ' + row.date + (row.actual_min ? ' · ' + formatDuration(row.actual_min) : '') })),
  ];
  const panelTitle = editing ? '设置同类' : panel?.kind === 'rows' ? panel.title : panel?.kind === 'routine' ? panel.value.title
    : panel?.kind === 'days' ? (panel.from === panel.to ? panel.from : weekRangeLabel(panel.from, panel.to))
      : panel?.kind === 'risks' ? '当前需要留意' : panel?.kind === 'risk-evidence' ? panel.risk.title
      : panel?.kind === 'search' ? '查找历史' : panel?.kind === 'draft' ? '生成周报草稿' : '帮我复盘';
  const rowsPanel = (title: string, rows: ActivityRow[], description?: string) =>
    open({ kind: 'rows', title, rows: [...rows].sort(rowsByDate), description });

  return <div className="page report-page">
    <header className="report-header">
      <div className="page__head">
        <h1 className="page-title">报告</h1>
        <button type="button" className="btn btn--sm btn--text" onClick={() => open({ kind: 'search' })}><Search size={15} aria-hidden="true" /> 查找历史</button>
      </div>
      <PeriodPicker scope={scope} ref={ref} end={end} picked={picked.value} book={book} years={data.years} monday={monday ?? true} change={change} />
    </header>
    {picked.invalid && <p className="meta" role="status">链接里的日期不可用，已打开当前期间。</p>}
    <ReportOverview coverage={activity.coverage} achievement={activity.achievements[0]?.title} book={book} bookSettled={focus.bookSettled} settled={settledDays} days={days}
      goal={goal} unknownCount={changed ? 0 : unknown.length}
      risks={risks} next={next} nextDate={nextDate} nextWeek={nextWeek} needsUpdate={changed > 0}
      onProgress={() => { if (goal) rowsPanel(goal.title + ' · 做成的事', goal.rows.filter(row => DONE_RESULTS.includes(row.bucket))); }}
      onUnknown={() => rowsPanel('待确认的事', unknown)}
      onRisks={() => open({ kind: 'risks' })}
      onRiskEvidence={() => { if (topRisk) open({ kind: 'risk-evidence', risk: topRisk }); }}
      onEvidence={() => { if (next) rowsPanel('下一步的依据', next.rows, next.text); }} />
    {changed > 0 && <div className="card row wrap gap8">
      <p className="meta grow" role="status">{changed} 天有改动，更新后可查看最新报告。</p>
      <button className="btn btn--primary btn--sm" type="button" disabled={rebuilding} onClick={() => void rebuild()}>
        <RefreshCw size={14} aria-hidden="true" /> {rebuilding ? '正在更新…' : '更新报告'}
      </button>
    </div>}

    {scope !== 'day' && settledDays < MIN_DAYS[scope] && <p className="meta">已结账天数较少，暂不比较趋势。空白日不算没做。</p>}
    {discovery && <button type="button" className="report-discovery" onClick={() => rowsPanel('发现的依据', discovery.rows, discovery.text)}>
      <Lightbulb size={18} aria-hidden="true" />
      <span><strong>一个小发现</strong><span className="task-title">{discovery.text}</span></span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>}
    {activity.achievements.length > 0 && <details className="card report-subsection">
      <summary>目标与补记成果 · {activity.achievements.length} 件</summary>
      <ul className="list">{activity.achievements.map(row => <li key={row.id} className="col">
        <strong className="task-title">{row.title}</strong><span className="meta">{row.date} · {row.label}</span>
      </li>)}</ul>
      <p className="meta">按完成日期归档，关联排期不会重复计分。</p>
    </details>}
    {!!follow.length && <a className="card row spread" href={follow.length===1 ? '#/tasks?id='+encodeURIComponent(follow[0].id) : '#/tasks?filter='+encodeURIComponent('待跟进')}>
      <strong>待跟进或临近截止 · {follow.length} 件</strong><span className="meta">查看事务 ›</span></a>}
    {activity.progress.length > 0 && <details className="card report-subsection">
      <summary>本期进展 · {activity.progress.length} 件</summary>
      <p className="meta">单独记录，不增加计划完成件数。</p>
      {activity.progress.map(row=><a className="row spread task-title" key={row.id} href={'#/tasks?id='+encodeURIComponent(row.id)}>
        {row.title}<span className="meta">{row.count} 次 {row.amount ? '· +'+row.amount+' '+row.unit : ''} ›</span></a>)}
    </details>}
    <Suspense fallback={null}><ReportConstraints key={periodKey} from={start} to={to} /></Suspense>
    <details className="card report-details" key={periodKey} open={detailsOpen} onToggle={event => {
      if (event.target === event.currentTarget) setDetailPeriod(event.currentTarget.open ? periodKey : null);
    }}>
    <summary className="disclosure-heading">查看明细{goals.length > 0 && ' · ' + goals.length + ' 个目标'}<ChevronRight size={18} aria-hidden="true" /></summary>
    {detailsOpen && <>
    <Section title="本期目标">
      <ReportGoalIndex key={periodKey} categories={activity.groups} goals={goals} goalRisks={goalRisks} onRows={rowsPanel} />
    </Section>
    {(modelAvailable || smartEnabled) && <div className="report-smart col gap8">
      <p className="meta">智能整理发送本期最多 24 个目标的类别、必要标题、完成标记，以及少量待处理事项和候选行动。结果用于报告展示。</p>
      <button className="btn btn--sm" type="button" aria-pressed={smartEnabled} onClick={() => {
        try { setSmartReportEnabled(!smartEnabled); setSmartEnabled(!smartEnabled); }
        catch { toast('没能保存智能整理设置，请重试'); }
      }}>{smartEnabled ? '关闭智能整理' : '开启智能整理'}</button>
      {smartEnabled && <p className="meta" role="status">{({
        loading: '正在整理，你可以继续查看本机报告。',
        ready: '已整理本期重点。',
        failed: '这次未能整理，仍可查看本机报告。',
        unconfigured: '配置模型后即可使用智能整理。',
        budget: '已达到模型费用上限，当前使用本机报告。',
        idle: changed ? '更新报告后会使用最新记录整理。' : '本期暂无可整理的记录。',
      })[smartStatus]}</p>}
      {smartEnabled && smartStatus === 'failed' && <button className="btn btn--sm" type="button" onClick={retrySmart}>重新整理</button>}
    </div>}
    <section className="hero card report-hero" aria-label="本期概览">
      <div className="hero__txt">
        <p className="meta num">已结账 {settledDays}/{days} 天 · 未记录日不计分{end > book && ' · 截至当前账本日'}</p>
        <h2 className="report-score">{stat.item_planned_cnt ? <><span className="report-score__label">做成</span> <strong className="num">{stat.item_done_cnt}/{stat.item_planned_cnt}</strong> <span className="report-score__label">件</span></> : '本期没有已结账的计划'}</h2>
        {stat.item_rate == null && <p className="hero__sub">{why}</p>}
        {!!settledDays && <p className="hero__sub num">计划 {formatDuration(stat.planned_min)} · 实录 {formatDuration(wd.actual_min)}</p>}
        {delta != null && current && previous && <p className="hero__sub">
          {delta === 0 ? '和' + comparisonLabel + '持平' : '比' + comparisonLabel + (delta > 0 ? '高 ' : '低 ') + Math.abs(delta) + ' 个百分点'}
          <br />本段已结账 {current.settled}/{current.days} 天 · 对比段 {previous.settled}/{previous.days} 天
        </p>}
      </div>
      {stat.item_rate != null && <ScoreRing segs={segs} rate={stat.item_rate} />}
      {(unknown.length > 0 || unplanned.length > 0) && <div className="row wrap gap8 report-links">
        {!!unknown.length && <button className="btn btn--sm" type="button" onClick={() => rowsPanel('待确认的事', unknown)}>{unknown.length} 件待确认 ›</button>}
        {!!unplanned.length && <button className="btn btn--sm" type="button" onClick={() => rowsPanel('计划外记录', unplanned)}>计划外记录 {unplanned.length} 笔 ›</button>}
      </div>}
    </section>

    {detailError && <LoadError retry={invalidate} />}
    {!detail && !detailError && <Skeleton rows={2} />}
    {series && <Section title={scope === 'year' ? '每月计划与完成' : scope === 'month' ? '每周计划与完成' : scope === 'week' ? '每天计划与完成' : '当天计划与完成'} icon={BarChart3}>
      <PlanActualChart pairs={series.pairs} max={series.max} onSelect={(from, to) => open({ kind: 'days', from, to })} />
      {scope === 'week' && <details className="report-subsection">
        <summary>近 8 周完成度</summary>
        <ul className="list report-trend">
          {trend?.map(row => <li key={row.start}>
            <button className="report-row" type="button" onClick={() => change(row.start)}>
              <span>{weekRangeLabel(row.start, addDays(row.start, 6))}</span>
              <span className="meta num">{row.rate == null || row.days < MIN_DAYS.week ? '数据不足' : Math.round(row.rate * 100) + '%'} · 已结账 {row.days} 天</span>
              <span className="report-trend__track" aria-hidden="true">
                {row.rate != null && row.days >= MIN_DAYS.week && <i style={{ inlineSize: Math.round(row.rate * 100) + '%' }} />}
              </span>
            </button>
          </li>)}
        </ul>
      </details>}
    </Section>}

    {(reviews.length > 0 || modelAvailable) && <Section title="复盘" icon={Lightbulb}>
      {reviews[0] ? <p>{reviews[0].text}</p> : <p className="meta">{changed ? '更新报告后，可以用最新记录复盘。' : '本期还没有足够的记录来建议调整。'}</p>}
      <div className="row wrap gap8">
        {reviews[0] && <button className="btn btn--sm" type="button" onClick={() => rowsPanel('复盘依据', reviews[0].rows)}>查看依据</button>}
        {modelAvailable && <button className="btn btn--sm" type="button" disabled={changed > 0} onClick={() => open({ kind: 'review' })}><Sparkles size={14} aria-hidden="true" /> 帮我复盘</button>}
        {modelAvailable && scope === 'week' && !!draftFacts.length && <button className="btn btn--sm" type="button" disabled={changed > 0} onClick={() => open({ kind: 'draft' })}>生成周报草稿</button>}
      </div>
    </Section>}

    <Section title="事务明细">
      <details className="report-subsection">
        <summary>做成的事 · {completed.length} 件</summary>
        <ReportRecords rows={completed.slice(0, 6)} />
        {completed.length > 6 && <button className="btn btn--sm" type="button" onClick={() => rowsPanel('做成的事', completed)}>查看全部</button>}
      </details>
      <details className="report-subsection">
        <summary>本期有过顺延或未完成 · {activity.history.length} 件事务</summary>
        <ul className="list">{activity.history.map((item, i) => <li key={item.rows[0].task_id ?? i}>
          <button className="report-row" type="button" onClick={() => rowsPanel(item.title, item.rows)}>
            <span className="task-title">{item.title}</span>
            <span className="meta num">排 {item.planned} 次
              {item.done > 0 && ' · 做成 ' + item.done}
              {item.shifted > 0 && ' · 顺延 ' + item.shifted}
              {item.partial > 0 && ' · 没做完 ' + item.partial}
              {item.missed > 0 && ' · 没做 ' + item.missed}
              {item.dropped > 0 && ' · 放弃 ' + item.dropped}
              {item.unknown > 0 && ' · 待确认 ' + item.unknown}
              {item.excluded > 0 && ' · 不计入 ' + item.excluded}</span>
          </button>
        </li>)}</ul>
        {!activity.history.length && <p className="meta">本期没有顺延、没做、没做完或主动放弃的已结账计划。</p>}
      </details>
      {RHYTHMS.map(rhythm => {
        const items = activity.patterns.filter(item => item.rhythm === rhythm.key);
        return items.length ? <RhythmDetails key={periodKey + rhythm.key} label={rhythm.label} items={items}
          select={item => rowsPanel(item.title, item.rows)} /> : null;
      })}
      <details className="report-subsection">
        <summary>周期日常 · {activity.recurring.length} 条规则</summary>
        <ul className="list">{activity.recurring.map((item, i) => <li key={item.title + i}>
          <button className="report-row" type="button" onClick={() => open({ kind: 'routine', value: item })}>
            <span className="task-title">{item.title}</span>
            <span className="meta num">应发生 {item.expected} · 有实录 {item.recorded} · 按期完成 {item.onTime} · 改期 {item.moved} · 停开 {item.cancelled} · 待确认 {item.pending}
              {item.missed > 0 && ' · 没完成 ' + item.missed}{item.excluded > 0 && ' · 不计入 ' + item.excluded}</span>
          </button>
        </li>)}</ul>
        {!activity.recurring.length && <p className="meta">这段没有安排过的周期日常。</p>}
      </details>
    </Section>

    {scope !== 'year' && chart?.cells.some(cell => cell.min > 0) && <Section title="时段分布" icon={Clock}>
      <HourHeat cells={chart.cells} />
    </Section>}
    {settledDays >= MIN_DAYS[scope] && !!insights?.length && <details className="card report-subsection">
      <summary>更多发现 · {insights.length} 条</summary>
      {scope === 'week' && <button className="btn btn--sm btn--quiet" onClick={async () => {
        const state = await runAction(() => silenceWorried(ref)); toast('已调整提醒，到 ' + state.until + ' 再看');
      }}><BellOff size={14} /> 少说批评的</button>}
      <ul className="col gap8">{insights.map(row => <li key={row.rule_id}>
        <InsightCard row={row} onAction={id => action(id, {})} onSilence={async rule => {
          const state = await runAction(() => silenceWeekInsights(rule, ref, scope));
          toast('这类先不提，到 ' + state.silenced_until + ' 再看');
        }} />
      </li>)}</ul>
    </details>}

    <div className="card row wrap gap8">
      <button className="btn btn--sm" type="button" disabled={changed > 0 || !settledDays} onClick={() => {
        exportCard(cardLines({
          label: periodTitle(scope, start, end), planned_min: stat.planned_min, done_min: stat.done_min,
          unplanned_min: stat.unplanned_min, unknown_min: stat.unknown_min, rate: stat.item_rate,
          done_cnt: stat.item_done_cnt, planned_cnt: stat.item_planned_cnt, settledDays, windowDays: days,
        }), 'daydiff-' + scope + '-' + start + '.png');
        toast('已生成分享卡');
      }}>导出分享卡</button>
      <a className="btn btn--sm" href={ledgerLink(reviseDate)}>去对账</a>
      {!changed && settledDays > 0 && <button className="btn btn--sm btn--quiet" type="button" disabled={rebuilding} onClick={() => void rebuild()}>
        {rebuilding ? '正在计算…' : '重新计算'}
      </button>}
    </div>
    </>}
    </details>

    {scope === 'week' && <WeeklyStory key={'story:' + periodKey} available={modelAvailable} scenes={scenes} changed={!!changed} evidence={data.evidenceKey} />}

    <Sheet open={!!panel} onClose={close} title={panelTitle}>
      {editing ? <ReportGroupEditor key={editing} title={editing} names={activity.groupNames} titles={activity.titles}
        modelAvailable={modelAvailable} separate={activity.separateTitles.has(normalize(editing))} back={() => setEditing(null)} /> : <>
        {panel?.kind === 'rows' && <>
          {panel.description && <p className="meta">{panel.description}</p>}
          <ReportRecords rows={panel.rows} group={setEditing} />
        </>}
        {panel?.kind === 'days' && chart && <>
          <ul className="list">{chart.days.filter(day => day.date >= panel.from && day.date <= panel.to).map(day => <li key={day.date} className="report-entry">
            <strong className="num">{day.date}</strong>
            <span className="meta">{day.settled ? '排了 ' + day.plan + ' 件 · 做成 ' + day.done + ' 件 · 待确认 ' + day.unknown + ' 件' : activity.coverage.states.get(day.date) ?? '未记录'}</span>
            <a href={ledgerLink(day.date)}>查看这天的对账</a>
          </li>)}</ul>
          {panel.from === panel.to && <ReportRecords rows={rows.filter(row => row.date === panel.from)} group={setEditing} />}
        </>}
        {panel?.kind === 'routine' && <ul className="list">{panel.value.occurrences.map((item, i) => <li key={item.date + i} className="report-entry">
          <span>{item.date} · {item.status}</span><a href={ledgerLink(item.date)}>查看这天的对账</a>
        </li>)}</ul>}
        {panel?.kind === 'search' && <ReportSearch key={periodKey} from={start} to={to} book={book} monday={monday ?? true} modelAvailable={modelAvailable}
          goals={goals} categories={activity.groups} groupNames={activity.groupNames} />}
        {panel?.kind === 'draft' && <ReportDraft facts={draftFacts} />}
        {panel?.kind === 'risks' && <>
          {sharedBlocker && <p className="meta">可能的共同卡点 · {sharedBlocker}</p>}
          <ul className="list">
          {risks.map(risk => <li className="report-entry" key={risk.id}>
            <strong className="task-title">{risk.title}</strong>
            <span className="meta">{riskReason(risk, book)}</span>
            <div className="row wrap gap8">
              <a href={riskLink(risk, book, focus.bookSettled)}>打开原事项</a>
              {risk.rows.length > 0 && <button className="btn btn--sm btn--quiet" type="button"
                onClick={() => open({ kind: 'risk-evidence', risk })}>查看依据</button>}
            </div>
          </li>)}
          {!risks.length && <li className="meta">当前没有需要留意的事项。</li>}
          </ul>
        </>}
        {panel?.kind === 'risk-evidence' && <div className="col gap8">
          <p>{riskReason(panel.risk, book)}</p>
          {sharedBlocker && panel.risk.id === topRisk?.id && <p className="meta">可能的共同卡点 · {sharedBlocker}</p>}
          <a href={riskLink(panel.risk, book, focus.bookSettled)}>打开原事项</a>
          {panel.risk.rows.length > 0 && <ReportRecords rows={panel.risk.rows} group={setEditing} />}
        </div>}
        {panel?.kind === 'review' && <div className="col gap8">
          {!reviews.length ? <p className="meta">需要多次可比较的已结账记录，才能给出有依据的建议。</p> : <>
            <p className="meta">发送本期最多 {reviews.length} 条汇总，模型从中选一条。日期明细留在本机。</p>
            {!selectedReview && <button type="button" className="btn btn--primary" disabled={!modelAvailable || review?.status === 'loading'}
              onClick={() => void ask(() => suggestReportReview(reviews.map(item => item.text)))}>获取复盘建议</button>}
            {review?.status === 'loading' && <p className="meta" role="status">正在挑选建议…</p>}
            {review?.status === 'empty' && <p className="meta" role="status">没有可用的建议，可以返回查看本期数据。</p>}
            {selectedReview && selectedAction && <>
              <p>{selectedReview.text}</p>
              <a className="btn btn--primary" href={selectedAction.href}>{selectedAction.label}</a>
              <ReportRecords rows={[...selectedReview.rows].sort(rowsByDate)} group={setEditing} />
            </>}
          </>}
        </div>}
      </>}
    </Sheet>
  </div>;
}
