import type { Parity, RoutineCategory, RoutineContext, RoutineInstance, RoutineRow } from '../types';
import { addDays, nowMinutes, rangeDates, toHM, todayISO } from '../core/date';
import { dayCycleOf, dayCycleRrule, describePattern, expandRoutine, isSingleDayRoutine } from '../core/routine';

const CAT_LABEL: Record<RoutineCategory, string> = {
  class: '上课', meeting: '例会', shift: '值班轮班', habit: '习惯健身',
  commute: '通勤', family: '家庭', work: '项目工作', other: '其他',
};
const DOW = ['一', '二', '三', '四', '五', '六', '日'];
const CYCLES = [['每天', 1, 0], ['隔天', 1, 1], ['练两天休一天', 2, 1], ['做五休二', 5, 2]] as const;

export const catLabel = (c: RoutineCategory): string => CAT_LABEL[c] ?? c;

export function routinePattern(row: RoutineRow, ctx: RoutineContext): string {
  if (row.rrule || isSingleDayRoutine(row)) return describePattern(row, ctx);
  if (row.weekdays.length === 7 && row.week_parity === 'all') return '每天';
  const days = row.weekdays.map(day => DOW[day - 1]).filter(Boolean).join('、');
  const repeat = row.week_parity === 'odd' ? '单周' : row.week_parity === 'even' ? '双周' : '每周';
  return days ? repeat + days : '请选择星期';
}

export function nextRoutine(row: RoutineRow, ctx: RoutineContext, now: Date): RoutineInstance | undefined {
  const today = todayISO(now);
  const start = row.start_date && row.start_date > today ? row.start_date : today;
  const horizon = addDays(start, 370);
  const end = row.end_date && row.end_date < horizon ? row.end_date : horizon;
  if (end < start || !row.start_time || !row.end_time) return;
  const clock = toHM(nowMinutes(now));
  for (const day of rangeDates(start, end)) {
    const hit = expandRoutine(row, day, ctx);
    if (hit && (day !== today || hit.start_time >= clock)) return hit;
  }
}

interface RoutineFormProps {
  row: RoutineRow;
  onChange: (patch: Partial<RoutineRow>) => void;
}

export function RoutineForm({ row, onChange: set }: RoutineFormProps) {
  const cycle = dayCycleOf(row.rrule);
  const cadence = cycle ? 'cycle' : row.rrule ? 'advanced' : 'week';

  return (
    <div className="col gap8">
      <label className="field">
        <span className="field__label">日程名称</span>
        <input className="input" value={row.title} placeholder="如 健身、部门周会" onChange={e => set({ title: e.target.value })} />
      </label>

      <div className="field">
        <span className="field__label">重复日期</span>
        <div className="seg routine-seg" role="group" aria-label="重复方式">
          <button type="button" aria-pressed={cadence === 'week'} onClick={() => set({ rrule: null, weekdays: row.weekdays.length ? row.weekdays : [1] })}>按星期</button>
          <button type="button" aria-pressed={cadence === 'cycle'} onClick={() => {
            if (!cycle) set({ rrule: dayCycleRrule(2, 1), weekdays: [], week_parity: 'all' });
          }}>按天循环</button>
          {cadence === 'advanced' && <button type="button" aria-pressed="true">自定义</button>}
        </div>
        {cadence === 'week' && <div className="row wrap gap8" role="group" aria-label="选择星期">
          {DOW.map((day, index) => {
            const n = index + 1;
            const selected = row.weekdays.includes(n);
            return <button key={day} type="button" className={'chip chip--sq' + (selected ? ' chip--on' : '')} aria-label={'星期' + day} aria-pressed={selected}
              onClick={() => set({ weekdays: selected ? row.weekdays.filter(d => d !== n) : [...row.weekdays, n].sort((a, b) => a - b) })}>{day}</button>;
          })}
        </div>}
        {cycle && <>
          <div className="row wrap gap8">
            {CYCLES.map(([label, work, rest]) => <button key={label} type="button"
              className={'chip' + (cycle.work === work && cycle.rest === rest ? ' chip--on' : '')}
              onClick={() => set({ rrule: dayCycleRrule(work, rest) })}>{label}</button>)}
          </div>
          <div className="routine-times">
            <label className="field"><span className="field__label">连做几天</span>
              <input className="input" type="number" min={1} value={cycle.work} onChange={e => set({ rrule: dayCycleRrule(Number(e.target.value) || 1, cycle.rest) })} />
            </label>
            <label className="field"><span className="field__label">休息几天</span>
              <input className="input" type="number" min={0} value={cycle.rest} onChange={e => set({ rrule: dayCycleRrule(cycle.work, Number(e.target.value) || 0) })} />
            </label>
          </div>
        </>}
      </div>

      <div className="routine-times">
        <label className="field"><span className="field__label">开始时间</span>
          <input className="input num" type="time" value={row.start_time} onChange={e => set({ start_time: e.target.value })} />
        </label>
        <label className="field"><span className="field__label">结束时间</span>
          <input className="input num" type="time" value={row.end_time} onChange={e => set({ end_time: e.target.value })} />
        </label>
      </div>

      <details className="routine-options">
        <summary>更多设置</summary>
        <div className="col gap8">
          <label className="field"><span className="field__label">类别</span>
            <select className="input" value={row.category} onChange={e => set({ category: e.target.value as RoutineCategory })}>
              {(Object.keys(CAT_LABEL) as RoutineCategory[]).map(c => <option key={c} value={c}>{CAT_LABEL[c]}</option>)}
            </select>
          </label>
          <label className="field"><span className="field__label">地点</span>
            <input className="input" value={row.location ?? ''} placeholder="选填" onChange={e => set({ location: e.target.value || null })} />
          </label>
          <div className="routine-times">
            <label className="field"><span className="field__label">从哪天起</span>
              <input className="input num" type="date" value={row.start_date ?? ''} onChange={e => set({ start_date: e.target.value || null })} />
            </label>
            <label className="field"><span className="field__label">到哪天结束（选填）</span>
              <input className="input num" type="date" value={row.end_date ?? ''} min={row.start_date ?? undefined} onChange={e => set({ end_date: e.target.value || null })} />
            </label>
          </div>
          {cadence === 'week' && <label className="field"><span className="field__label">单双周</span>
            <select className="input" value={row.week_parity} onChange={e => set({ week_parity: e.target.value as Parity })}>
              <option value="all">每周</option><option value="odd">只在单周</option><option value="even">只在双周</option>
            </select>
          </label>}
          {cadence !== 'cycle' && <label className="field"><span className="field__label">高级重复规则（RRULE）</span>
            <input className="input num" value={row.rrule ?? ''} placeholder="如 FREQ=MONTHLY;BYDAY=1MO"
              onChange={e => set({ rrule: e.target.value || null })} />
          </label>}
        </div>
      </details>
    </div>
  );
}
