import '../theme/timeline.css';
/** 计划与实录共用同一条按账本日排列的时间刻度。 */
import { ArrowRight, Check, Clock3, HelpCircle, Minus, X } from 'lucide-react';
import { packColumns } from '../core/axis';
import type { DayBlock, DayView } from '../db/day';
import type { Bucket } from '../types';
import { formatDuration, nowMinutes, toHM } from '../core/date';
import { isPlanDone } from '../core/plan';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { conflictsWith, freeRanges, minutesInBook, overlaps, rangeLabel, snap, timelineScale, type Range } from '../core/timeline';
import { retime, timedBlocks } from '../db/timeline';
import { fromBlock, type Entry, type Preview, type Highlight } from './entry';
import { useAxisGesture } from './useAxisGesture';
import { toast, undoable } from './toast';

const BUCKET_LABEL: Record<string, [string, string]> = {
  done: ['bucket--done', '已完成'],
  overrun: ['bucket--over', '超时'],
  early: ['bucket--early', '提前收工'],
  partial: ['bucket--partial', '没做完'],
  shifted: ['bucket--defer', '已顺延'],
  missed: ['bucket--miss', '没做'],
  unknown: ['bucket--unknown', '没判定'],
  unplanned: ['bucket--unplanned', '计划外'],
  excluded: ['bucket--unknown', '这次不算'],
  dropped: ['bucket--miss', '不做了'],
};

export const bucketLabel = (bucket?: string | null): string => (bucket ? BUCKET_LABEL[bucket]?.[1] ?? bucket : '');
export const bucketClass = (bucket?: string | null): string => (bucket ? BUCKET_LABEL[bucket]?.[0] ?? '' : '');
export const planStatusLabel = (bucket?: Bucket): string =>
  isPlanDone(bucket) ? '已完成' : bucketLabel(bucket ?? 'unknown');

export const KIND_CLASS = { baseline: 'block--baseline', plan: 'block--plan', actual: 'block--actual', unplanned: 'block--unplanned' } as const;

/**
 * 三种「块」一眼分得开（用户 11-25：日常事情和普通事情颜色区分）：
 * 底图＝灰（结构性，不判做没做）、日常＝青（自己循环的事，从日常/模板生成）、临时事务＝蓝（一句话排进去的）。
 * 日常在 11-24 之后也算计划，所以 kind 分不出来，只能看它挂没挂 routine。
 */
export function blockClass(b: DayBlock): string {
  if (b.kind !== 'plan') return KIND_CLASS[b.kind];
  const s = b.slot;
  return s && (s.source === 'routine' || s.routine_id) ? 'block--routine' : KIND_CLASS.plan;
}

/**
 * 「完成事件和未完成事件颜色区分」（用户 11-25）：颜色是第二编码，形状是第一编码——
 * 薄块上写不下「已完成」三个字时，✓ / ✕ / ？ 仍然说得出这一格的结局（design §4.2 三重编码、WCAG 1.4.1）。
 */
const STATE_ICON = {
  done: Check, overrun: Clock3, early: Clock3, partial: Clock3, shifted: ArrowRight,
  missed: X, dropped: Minus, unknown: HelpCircle, excluded: Minus,
} as const;

export function StateMark({ bucket, small }: { bucket?: string | null; small?: boolean }) {
  const Icon = STATE_ICON[(bucket ?? 'unknown') as keyof typeof STATE_ICON] ?? HelpCircle;
  return <Icon size={small ? 12 : 13} aria-hidden="true" className={'state-mark ' + bucketClass(bucket)} />;
}


/** 同一时段挤不下（超过列数上限）的块，收进「＋N」而不是压在第 0 列上假装看不见 */
function overflowGroups(blocks: DayBlock[]): { min: number; list: DayBlock[] }[] {
  const map = new Map<number, DayBlock[]>();
  for (const b of blocks) {
    if (!b.overflow) continue;
    const key = Math.floor(b.start / 30) * 30;
    map.set(key, [...(map.get(key) ?? []), b]);
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([min, list]) => ({ min, list }));
}

/** 一条格子的第二行话：先说打算投多少，再说实际记到多少，底图永远标「固定」 */
export function blockMeta(b: DayBlock): string {
  const real = (b.logs ?? []).reduce((s, l) => s + (l.minutes ?? 0), 0)
    || (b.log ? b.log.minutes ?? 0 : 0);
  if (b.kind === 'baseline') {
    return formatDuration(b.end - b.start) + ' 固定' + (real ? ' · 实录 ' + formatDuration(real) : '');
  }
  if (b.kind === 'plan') {
    const est = b.slot?.minutes ?? b.planned_min ?? 0;
    const got = b.item?.actual_min ?? real;
    return '计划 ' + formatDuration(est) + (got ? ' · 实际 ' + formatDuration(got) : ' · ' + (b.pendingRoutine ?? '还没记'));
  }
  return '实录 ' + formatDuration(b.minutes ?? b.end - b.start);
}

export interface TimeAxisProps {
  view: DayView;
  compare: boolean;
  preview: Preview | null;
  highlight: Highlight | null;
  picking: boolean;
  onEntry: (value: Entry) => void;
  onSaved: (id: string, date: string) => void;
  onBlock: (b: DayBlock) => void;
  onMore: (min: number, list: DayBlock[]) => void;
}

let lastPosition: number | undefined;
export function TimeAxis({ view, compare, preview, highlight, picking, onEntry, onSaved, onBlock, onMore }: TimeAxisProps) {
  const canvas = useRef<HTMLDivElement>(null), scroll = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const [selectedTime, setSelectedTime] = useState<number | null>(null);
  const { plans, actual, busy } = useMemo(() => timedBlocks(view), [view]);
  const now = !view.is_today ? null : minutesInBook(nowMinutes(new Date()), view.cut_hour);
  const editable = view.editable && !view.settled;
  const canLog = !view.is_future;
  const scale = timelineScale(busy, view.cut_hour, now, expanded || !!preview);
  const unit = zoom * 1.5;
  const top = (m: number) => scale.offset(m) * unit;
  const at = (y: number) => scale.minute((y - (canvas.current?.getBoundingClientRect().top ?? 0)) / unit);
  const frame = (r: Range) => ({ top: top(r.start), height: Math.max(1, top(Math.min(scale.end, r.end)) - top(r.start)) });
  const remainingStart = Math.max(now ?? scale.start, 420);
  const remainingEnd = remainingStart >= 1380 ? scale.end : 1380;
  const upcoming = freeRanges(busy, remainingStart, remainingEnd);
  const locate = (m: number) => {
    const el = scroll.current;
    if (el) el.scrollTop = top(m) - el.clientHeight * .34;
  };
  useLayoutEffect(() => {
    locate(lastPosition ?? now ?? plans[0]?.start ?? 540);
  }, [view.date]);
  useLayoutEffect(() => {
    if (selectedTime != null) { locate(selectedTime); setSelectedTime(null); }
  }, [selectedTime, expanded]);
  const previousMinute = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (preview) {
      if (previousMinute.current == null) previousMinute.current = lastPosition ?? now ?? preview.start;
      el.scrollTop = top(preview.start) - Math.max(16, Math.min(el.clientHeight * .18, window.innerHeight * .42 - el.getBoundingClientRect().top - 60));
    } else if (previousMinute.current != null) {
      locate(previousMinute.current);
      previousMinute.current = null;
    }
  }, [preview?.start, preview?.end]);
  const focused = highlight?.date === view.date ? busy.find(b => b.id === highlight.id) ??
    plans.find(b => b.logs?.some(l => l.id === highlight.id)) : undefined;
  useLayoutEffect(() => {
    if (focused) {
      locate(focused.start);
      const target = scroll.current;
      if (target && (target.getBoundingClientRect().top < 0 || target.getBoundingClientRect().bottom > window.innerHeight - 100))
        target.scrollIntoView({ block: 'center' });
    }
  }, [focused?.id, highlight?.stamp]);
  const adjust = (value: number, y?: number) => {
    const el = scroll.current;
    if (!el) return;
    const z = Math.max(.75, Math.min(3, value));
    const anchor = y == null ? el.clientHeight / 2 : y - el.getBoundingClientRect().top;
    const next = (el.scrollTop + anchor) * z / zoom - anchor;
    setZoom(z);
    requestAnimationFrame(() => { el.scrollTop = next; });
  };
  const movable = plans.filter(b => editable && b.kind === 'plan' && b.slot && !b.slot.routine_id &&
    b.slot.source !== 'routine' && b.slot.source !== 'calendar' && !b.locked && !isPlanDone(b.item?.bucket)
    && b.id !== view.timer?.slot_id && b.end <= scale.end);
  function create(m: number, side?: string, until?: number) {
    if (side === 'log' && !canLog) { toast('尚未发生，请在计划列安排'); return; }
    const minute = Math.max(scale.start, Math.min(scale.end - 15, snap(m)));
    const near = now != null && Math.abs(m - now) <= 7 && !until && !side;
    const mode = picking || side === 'plan' || !canLog ? 'plan' : !editable || side === 'log' ? 'log'
      : near && !view.timer ? 'timer' : now != null && minute >= now ? 'plan' : 'log';
    if (mode === 'plan' && !editable) { toast('这天的计划已锁定'); return; }
    if (mode === 'log' && (!canLog || now != null && minute >= now)) { toast('未来的时间可以在计划列安排'); return; }
    const match = mode === 'log' && plans.find(b => b.kind === 'plan' && b.start <= minute && minute < b.end && !b.item?.log_ids.length);
    const start = match && !until ? match.start : minute;
    const end = Math.min(until ?? (match ? match.end : start + 30), mode === 'log' && now != null ? now : scale.end);
    onEntry({ ...(match ? fromBlock(match, 'log') : {}), mode, framed: until != null, start: mode === 'timer' ? now ?? minute : start, minutes: end - start });
  }
  const { drag, selected, select } = useAxisGesture({ canvas, at, first: scale.start, last: scale.end, zoom, scale: adjust,
    movable: picking ? [] : movable, finish: async d => {
      const b = d.block;
      if (!b?.slot) { create(d.start, d.side, d.end); return; }
      if (busy.some(t => t.id !== b.id && conflictsWith(d, t))) {
        onEntry({ ...fromBlock(b, 'plan'), start: d.start, minutes: d.end - d.start });
        return;
      }
      try {
        const result = await retime(b.slot, { start: d.start, minutes: d.end - d.start, priority: b.slot.priority ?? 'normal', remind: b.slot.remind_at });
        if (!result) { toast('这条计划已变化，请重新选择'); return; }
        await undoable('已调整到 ' + rangeLabel(d), result.revert);
        onSaved(b.id, view.date);
      } catch { toast('调整失败，原计划已保留'); }
    } });
  const ghost = drag ?? preview;
  const ghostSide = drag?.side ?? preview?.mode;
  const rows = compare ? [plans, actual] : [[...plans, ...actual.filter(b => view.blocks.some(v => v.id === b.id))]];
  const lanes = rows.map(list => {
    const copy = list.map(b => ({ ...b, overflow: false }));
    packColumns(copy, compare ? 2 : 3);
    return copy;
  });
  const ticks = Array.from({ length: 24 }, (_, i) => scale.start + i * 60)
    .filter(t => !scale.folds.some(f => f.start < t && t < f.end));

  return <div className="timeline col gap8">
    <div className="timeline-tools row spread">
      <span className="meta">{view.editable ? '至 ' + toHM(remainingEnd) + ' 空闲 ' + formatDuration(upcoming.reduce((sum, g) => sum + g.end - g.start, 0)) +
        ' · 最长 ' + formatDuration(Math.max(0, ...upcoming.map(g => g.end - g.start))) : '点空白补记'}</span>
      <div className="row">
        <button className="axis-tool" aria-label="缩小时间轴" disabled={zoom <= .75} onClick={() => adjust(zoom - .25)}>−</button>
        <button className="axis-tool" aria-label="放大时间轴" disabled={zoom >= 3} onClick={() => adjust(zoom + .25)}>＋</button>
        {(expanded || !!scale.folds.length) && <button className="axis-tool" onClick={() => {
          setSelectedTime(at((scroll.current?.getBoundingClientRect().top ?? 0) + (scroll.current?.clientHeight ?? 0) / 3));
          setExpanded(!expanded);
        }}>{expanded ? '折叠' : '全天'}</button>}
      </div>
    </div>
    {compare && <div className="timeline-head"><span>计划</span><span>{canLog ? '实际' : '实际 · 尚未发生'}</span></div>}
    <div className="timeline-wrap">
      <div className="timeline-scroll" ref={scroll} onScroll={e => {
        if (preview) return;
        lastPosition = scale.minute((e.currentTarget.scrollTop + e.currentTarget.clientHeight * .34) / unit);
      }}>
        <div className="timeline-canvas" ref={canvas} style={{ height: scale.height * unit }}>
          {ticks.map(t => <div key={t} className="timeline-tick num" style={{ top: top(t) }}>
            {t >= 1440 && t === 1440 ? '次日' : toHM(t)}</div>)}
          <div className="timeline-lanes">
          {lanes.map((lane, index) => {
            const side = compare ? index ? 'log' : 'plan' : undefined;
            return <div className="timeline-lane" key={index} data-side={side}>
              <button className="timeline-space" type="button" disabled={side === 'log' && (!canLog || picking)}
                aria-label={side === 'log' ? canLog ? '补记实际' : '尚未发生，请在计划列安排' : side === 'plan' ? '新建计划' : '选择时段'}
                onClick={e => { if (selected) { select(''); return; } create(e.detail ? at(e.clientY) : at((scroll.current?.getBoundingClientRect().top ?? 0) + 100), side); }} />
              {lane.filter(b => !b.overflow).map(b => {
                const height = frame(b).height;
                const status = b.kind === 'plan' ? b.item?.bucket : undefined;
                const done = isPlanDone(status);
                const chosen = selected === b.id && movable.some(m => m.id === b.id);
                const pos = { ...frame(b), left: (b.col / b.cols * 100) + '%', width: 100 / b.cols + '%' };
                const conflict = b.kind === 'plan' && plans.some(t => t.id !== b.id && overlaps(t, b));
                const lit = focused?.id === b.id || !compare && b.logs?.some(l => l.id === highlight?.id);
                return <div className="timeline-item" style={pos} key={b.id} data-selected={chosen || undefined}>
                  <button type="button" className={'block ' + blockClass(b) + (view.timer?.slot_id === b.id ? ' block--timing' : '')}
                    data-slot={b.slot?.id} data-priority={b.slot?.priority} data-done={done || undefined} data-lit={lit || undefined}
                    data-conflict={conflict || undefined} data-thin={height < 40 || undefined} aria-label={b.title + ' ' + rangeLabel(b) + ' ' + blockMeta(b)}
                    onClick={() => {
                      select('');
                      if (picking) { create(b.start, 'plan'); return; }
                      onBlock(b);
                    }}>
                    <strong className="block--title">{done && '✓ '}{b.slot?.priority === 'must' && '！'}{b.title}</strong>
                    {height >= 40 && <span className="meta num">{rangeLabel(b)}</span>}
                    {height >= 66 && <span className="meta">{blockMeta(b)}</span>}
                  </button>
                  {chosen && (['start','end'] as const).map(edge => <button key={edge} className="timeline-handle" data-edge={edge}
                    data-slot={b.id} aria-label={edge === 'start' ? '调整开始时间' : '调整结束时间'} onClick={() => { select(''); onEntry(fromBlock(b, 'plan')); }} />)}
                </div>;
              })}
              {overflowGroups(lane).map(g => <button key={g.min} className="axis__more chip" style={{ top: top(g.min) }}
                onClick={() => onMore(g.min, g.list)}>＋{g.list.length}</button>)}
            </div>;
          })}
          {scale.folds.map(f => <button key={f.start} className="timeline-fold" style={frame(f)}
            onClick={() => { setSelectedTime((f.start + f.end) / 2); setExpanded(true); }}>{rangeLabel(f)} 空闲 · 展开</button>)}
          {now != null && view.timer && !plans.some(p => p.id === view.timer?.slot_id) && <span
            className="timeline-running" style={{ top: top(now) }}>计时中 · {view.timer.title}</span>}
          {now != null && <div className="axis__now" style={{ top: top(now) }}><span className="axis__now-dot" /><span className="axis__now-label num">{toHM(now)}</span></div>}
          {ghost && <div className="timeline-ghost" style={{ ...frame(ghost), ...(compare && { width: '50%', left: ghostSide === 'plan' ? 0 : '50%' }) }}>
            <span>{rangeLabel(ghost)} · {drag?.block?.title ?? preview?.title ?? '新事项'}</span>
          </div>}
          </div>
        </div>
      </div>
      {now != null && <button className="timeline-now" onClick={() => locate(now)}>回到现在</button>}
    </div>
    <span className="meta">{selected ? '拖动上下手柄调整时长，点空白取消选中' : editable ? '点空白添加 · 长按框选或移动计划 · 双指缩放' : '点空白补记 · 长按框选 · 双指缩放'}</span>
  </div>;
}
