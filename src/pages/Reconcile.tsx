/**
 * 对账页（PRD §4.4/§4.5）：七桶结算条 + 待判队列 + 欠账榜 + 合计校验。
 * 判据一律走 previewDay（现场算），结账只是把这一份固化成 diff_report 与日桶，
 * 所以「判完就看到数变」不需要刷新。
 */
import { useEffect, useState } from 'react';
import { CalendarDays, Calculator, Check, ChevronDown, CircleAlert, ClipboardCheck, ShieldQuestion, Undo2, Zap } from 'lucide-react';
import { auditAccounts, confirmDay, loadDay, pendingRulings, readDayReport, previewDay, SettlementBlocked, stalledBoard } from '../db/diff';
import type { ReconcileResult } from '../core/reconcile';
import { closingLine } from '../core/moments';
import { bucketSegments } from '../core/charts';
import { BucketBar } from '../ui/Charts';
import { bucketClass, bucketLabel } from '../ui/TimeAxis';
import { DescEdit, editDesc, JudgeCard } from '../ui/JudgeCard';
import { Section, Skeleton, EmptyState } from '../ui/bits';
import { ASK_BUDGET } from '../db/insight';
import { addDays, canReviewLedger, formatDuration } from '../core/date';
import { todayLedger } from '../db/day';
import { settingGet } from '../db/db';
import { deferredPlanChecks } from '../db/notify';
import { settlementChecks } from '../core/plan';
import { invalidate, runAction, useDayBook, useLive, useMinuteClock } from '../ui/live';
import { replaceRouteQuery, routeDate, routeQuery, useHash } from '../ui/route';
import { LoadError } from '../ui/bits';
import { TRUST_GATE } from '../core/reconcile';
import { settlementToast, toast } from '../ui/toast';

/** 七桶里真正占账的七条；excluded/dropped 只改分母与榜单，不进结算条（types.ts 的注释） */
const OCCUPY = ['done', 'overrun', 'early', 'partial', 'shifted', 'missed', 'unknown', 'unplanned'] as const;

export function ReconcilePage() {
  // #/reconcile?d=YYYY-MM-DD：今日页的「去判定」要跳到它说的那一天，而不是默认的昨天
  const book = useDayBook(todayLedger);
  const now = useMinuteClock();
  const hash = useHash();
  const query = routeQuery(hash);
  const itemFromLink = query.get('item');
  const picked = routeDate(query.get('d'), addDays(book, -1), book);
  const date = picked.value;
  const [showAllFor, setShowAllFor] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(itemFromLink);
  useEffect(() => setEditingId(itemFromLink), [date, itemFromLink]);
  const [saving, setSaving] = useState(false);
  const { data, ready, error } = useLive(async () => {
    const [bundle, cut, deferred, report, audit, stalled] = await Promise.all([
      loadDay(date), settingGet('day_cut_hour'), deferredPlanChecks(date),
      readDayReport(date), auditAccounts(date), stalledBoard(addDays(date, -27), date),
    ]);
    const res: ReconcileResult = await previewDay(date, { bundle });
    return { res, report, audit, stalled, archived: bundle.archived, cut: Number(cut ?? '4'), slots: bundle.slots, deferred };
  }, [date], null);

  if (error) return <div className="page"><LoadError retry={invalidate} /></div>;
  if (!ready || !data) return <div className="page"><h1 className="page-title">对账</h1><Skeleton rows={6} /></div>;
  const { res, report, audit, stalled } = data;
  const m = res.metrics;
  const settled = !!report?.confirmed_at;
  const reviewAllowed = settled || canReviewLedger(date, now);
  const { future, waiting } = settlementChecks(res.items, data.slots, data.deferred, data.cut, now);
  const pending = reviewAllowed ? pendingRulings(res, { includeInferredMisses: !settled || waiting.size > 0 })
    .filter(item => !future.has(item.plan_slot_id ?? '') && (!settled || item.bucket === 'unknown' || waiting.has(item.plan_slot_id ?? '')))
    .sort((a, b) => Number(waiting.has(b.plan_slot_id ?? '')) - Number(waiting.has(a.plan_slot_id ?? ''))) : [];
  const blocked = future.size ? future.size + ' 件计划时段还没结束' : waiting.size ? waiting.size + ' 件留到结账的事待确认' : '';
  const asked = showAllFor === date ? pending : pending.slice(0, ASK_BUDGET.day);
  // 这天既没计划也没实录：摆七行 0min 和四条「= 0」的守恒式，只会让人以为账本坏了
  const bare = !res.items.length && !res.unplanned.length;
  const lowTrust = m.record_trust != null && m.record_trust < TRUST_GATE;
  const changed = !!report?.needs_recompute;
  const summary = closingLine(res.items);
  const showDock = reviewAllowed && !bare && (!settled || changed);

  async function saveDay() {
    if (saving || !reviewAllowed || blocked) return;
    setSaving(true);
    try {
      const { result, accountsBroken, rollover } = await runAction(() => confirmDay(date, book, new Date()));
      const score = result.metrics.score;
      const first = !settled && !accountsBroken;
      const saved = settled ? '已重算' : '已结账';
      settlementToast(accountsBroken ? '账已保存，请查看合计校验'
        : score == null ? saved + '，完成度暂不显示'
          : saved + ' · 完成度 ' + score + '%', rollover, first ? 'close' : undefined);
    } catch (error) {
      toast(error instanceof SettlementBlocked ? error.message : '这次没保存成功，请再试一次');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={'page reconcile-page' + (showDock ? ' page--dock' : '')}>
      <header className="page__head reconcile-heading">
        <div>
          <h1 className="page-title">对账</h1>
          <p className="meta">{changed ? '有新改动，待更新报告' : settled ? '已结账' : bare && date < book ? '未记录，无需补账' : data.archived ? '已归档 · 未确认，可按需补记' : reviewAllowed ? pending.length ? '核对待确认的计划' : '查看这天的记录' : '今天 18:00 后可以结账'}</p>
        </div>
        <div className="reconcile-date">
          <CalendarDays size={18} aria-hidden="true" />
          <span className="num" aria-hidden="true">{date.replaceAll('-', '/')}</span>
          <input type="date" aria-label="对账日期" value={date} max={book} onClick={event => {
            try { event.currentTarget.showPicker?.(); } catch { /* 使用浏览器原生控件。 */ }
          }} onChange={event => {
            if (event.target.value) replaceRouteQuery('#/reconcile', new URLSearchParams({ d: event.target.value }));
          }} />
        </div>
      </header>

      {picked.invalid && <p className="meta" role="status">链接里的日期不可用，已打开当前账本。</p>}
      {!bare && changed && (
        <p className="meta" role="status">这里已显示最新记录。点「更新报告」把改动带入报告。</p>
      )}
      {!bare && lowTrust && (
        <div className="gate-note">
          <CircleAlert size={16} aria-hidden="true" />
          <span className="meta">
            已确认的计划少于 {Math.round(TRUST_GATE * 100)}%，完成度暂不显示。{pending.length ? '可以先核对下面的事项。' : '可以补记已经发生的事。'}
          </span>
        </div>
      )}

      {bare ? (
        <Section title={date + ' 的账'} icon={ClipboardCheck} right={<span className="meta num">计划 0min · 实际 0min</span>}>
          <EmptyState
            title="这天既没排计划，也没记实录"
            hint="这天还没有条目。没记的日子不算「没做」。"
            action={<a className="btn btn--sm btn--primary" href="#/today">去今日页排一件事</a>}
          />
        </Section>
      ) : (
        <>
          {reviewAllowed && <Section title={pending.length ? '还有 ' + pending.length + ' 件待确认' : settled ? '计划已核对' : '可以结账'} icon={ShieldQuestion}>
            {summary && <p className="meta">全部计划 · {summary}</p>}
            {pending.length ? (
              <>
                <ul className="judge-list">
                  {asked.map(it => <li key={it.plan_slot_id || it.title}><JudgeCard item={it} date={date} compact settled={settled} /></li>)}
                </ul>
                {pending.length > asked.length && (
                  <button className="btn btn--sm btn--quiet" onClick={() => setShowAllFor(date)}>展开其余 {pending.length - asked.length} 件</button>
                )}
              </>
            ) : future.size ? <p className="meta">时段结束后的事项会在这里等你确认。</p>
              : !summary && <p className="meta">这天的记录已核对。</p>}
          </Section>}

          {res.items.length > 0 && <details key={date} open={itemFromLink && res.items.some(item => item.plan_slot_id === itemFromLink) ? true : undefined} className="card reconcile-details">
            <summary className="disclosure-heading">查看全部事项 · {res.items.length} 件<ChevronDown size={18} aria-hidden="true" /></summary>
            <ul className="list">
              {res.items.map(item => {
                const id = item.plan_slot_id ?? '';
                const canJudge = reviewAllowed && !!id && !future.has(id);
                const editing = canJudge && id === editingId;
                const status = bucketLabel(item.bucket) + (item.shifted_to ? (item.bucket === 'shifted' ? '到 ' : ' · 顺延到 ') + item.shifted_to : '');
                return <li key={id || item.title}>
                  {canJudge ? <button type="button" className="reconcile-entry reconcile-entry--result" aria-label={'核对 ' + item.title}
                    aria-expanded={editing} onClick={() => setEditingId(editing ? null : id)}>
                    <span className="task-title">{item.title}</span>
                    <span className={'chip chip-sm ' + bucketClass(item.bucket)}>{status}</span>
                    <span className="meta">{editing ? '收起' : item.bucket === 'unknown' ? '核对' : '重选'}</span>
                  </button> : <div className="reconcile-entry"><span className="task-title">{item.title}</span><span className="meta">{status}</span></div>}
                  {editing && <JudgeCard item={item} date={date} settled={settled} />}
                </li>;
              })}
            </ul>
          </details>}

          <Section title="这天的合计" icon={ClipboardCheck} right={<span className="meta num">计划 {formatDuration(m.planned_min)} · 实录 {formatDuration(m.actual_min)}</span>}>
            {m.item_planned_cnt > 0 && <p className="meta">计分计划做成 {m.item_done_cnt}/{m.item_planned_cnt} 件{m.score == null ? '' : ' · 完成度 ' + m.score + '%'}</p>}
            <details className="card reconcile-details">
              <summary>查看完成、顺延和计划外明细</summary>
              <BucketBar segs={bucketSegments(m.minutes_by_bucket)} />
              <ul className="bucket-bar">
              {OCCUPY.filter(b => m.cnt_by_bucket[b] || m.minutes_by_bucket[b]).map(b => {
                const min = m.minutes_by_bucket[b] ?? 0;
                const cnt = m.cnt_by_bucket[b] ?? 0;
                return (
                  <li key={b} className={'bucket ' + bucketClass(b)}>
                    <span className="grow">{bucketLabel(b)}{b === 'unplanned' ? '（计划外也计入实际）' : ''}</span>
                    <span className="num">{formatDuration(min)}</span>
                    <span className="meta num">{cnt} 条</span>
                  </li>
                );
              })}
              </ul>
              {m.excluded_cnt > 0 && <p className="meta">这次不算 {m.excluded_cnt} 件，完成度分母已扣除。</p>}
              {m.shift_cnt > 0 && <p className="meta">本次有 {m.shift_cnt} 件正常顺延，计入目标日的计划。</p>}
              {m.inferred_min > 0 && <p className="meta">根据记录推定完成了 {formatDuration(m.inferred_min)}。</p>}
            </details>
          </Section>

          {res.unplanned.length > 0 && (
            <Section title="计划外" icon={Zap} right={<span className="meta num">{formatDuration(m.unplanned_min)}</span>}>
              <ul className="list">
                {res.unplanned.map(u => (
                  <li key={u.log_ids[0] ?? u.title} className="row spread">
                    <span className="grow">{u.title}</span>
                    <span className="meta num">{formatDuration(u.actual_min)}</span>
                    {!settled && <DescEdit value={u.title} onSave={t => editDesc({ task_id: u.task_id, log_id: u.log_ids[0] }, t)} />}
                  </li>
                ))}
              </ul>
              <p className="meta">计划外也算已用，所以会超过计划。</p>
            </Section>
          )}
        </>
      )}

      <Section title="欠账" icon={CircleAlert} right={<span className="meta">近 28 天，按顺延次数与欠账时长排</span>}>
        {stalled.length ? (
          <ul className="list">
            {stalled.slice(0, 6).map(s => (
              <li key={s.task_id} className="row spread">
                <a href="#/today?pick=1">{s.title}</a>
                <span className="meta num">顺延 {s.shift_count} 次 · {s.missed_min ? '欠 ' + formatDuration(s.missed_min) : '都没定时长'} · {s.times} 回</span>
              </li>
            ))}
          </ul>
        ) : <p className="meta">近 28 天没有反复没做的事。</p>}
        <div className="row wrap gap8 aside-note">
          <span className="meta">放弃的不在这里；改天再说的还能捞回来。</span>
        </div>
      </Section>

      {!bare && (
        <details className="card reconcile-details" open={audit.ok ? undefined : true}>
          <summary className={audit.ok ? 'meta' : 'warn-line'}><Calculator size={14} aria-hidden="true" />{audit.ok ? '合计校验' : '合计校验未通过'}</summary>
          <ul className="list audit">
            {audit.rows.map(l => <li key={l.text} className={'meta num' + (l.ok ? '' : ' warn-line')}>{l.text}</li>)}
          </ul>
          {report && (
            <p className="meta">已存的报告：第 {report.version} 版，计划 {report.planned_min} 分、实际 {report.actual_min} 分、没判定 {report.unknown_min} 分。
              {report.narrative ? ' 叙述：' + report.narrative : ''}</p>
          )}
        </details>
      )}
      {showDock && <div className="action-dock reconcile-dock">
        <span className="meta" role="status">{blocked || (pending.length ? pending.length + ' 件待确认' : changed ? '改动已保存' : date === book ? '今天辛苦了' : '这天可以结账了')}</span>
        <button className="btn btn--primary" type="button" aria-label={settled || saving ? undefined : '合上账本，结账'} disabled={saving || !!blocked} onClick={() => void saveDay()}>
          {settled ? <Undo2 size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
          {saving ? '正在保存…' : changed ? '更新报告' : '合上账本'}
        </button>
      </div>}
    </div>
  );
}
