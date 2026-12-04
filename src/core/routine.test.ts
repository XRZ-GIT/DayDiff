import { describe, expect, it } from 'vitest';
import { dayCycleOf, dayCycleRrule, describePattern, expandRoutine, findCollisions, instanceMinutes, parseRrule } from './routine';
import { semesterWeek } from './date';
import { ctx, routine } from '../test/fixtures';

/** PRD §4.1 验收 + §9 风险表「校园逻辑泄漏进核心」的回归项。 */
describe('expandRoutine · 校园模板', () => {
  const linear = routine({
    title: '线性代数',
    category: 'class',
    location: 'A302',
    weekdays: [1],
    week_parity: 'odd',
    start_time: '08:30',
    end_time: '10:05',
  });

  it('单周命中：3-02 有、3-09 无、3-16 有', () => {
    expect(expandRoutine(linear, '2026-03-02', ctx)).not.toBeNull();
    expect(expandRoutine(linear, '2026-03-09', ctx)).toBeNull();
    expect(expandRoutine(linear, '2026-03-16', ctx)).not.toBeNull();
  });

  it('anchor 是学期第 1 周周一', () => {
    expect(semesterWeek('2026-03-02', ctx.anchor_date, true)).toBe(1);
    expect(semesterWeek('2026-03-09', ctx.anchor_date, true)).toBe(2);
    expect(semesterWeek('2026-03-01', ctx.anchor_date, true)).toBe(0);
  });

  it('停开该日实例消失，且不影响周次计数', () => {
    const cancelled = routine({ ...linear, cancel_dates: ['2026-03-16'] });
    expect(expandRoutine(cancelled, '2026-03-16', ctx)).toBeNull();
    // 单周的下一格是第 5 周（3-30），不是被顶前的 3-23——周次只跟 anchor 挂钩，不因停开而前移
    expect(expandRoutine(cancelled, '2026-03-23', ctx)).toBeNull();
    const next = expandRoutine(cancelled, '2026-03-30', ctx);
    expect(next).not.toBeNull();
    expect(semesterWeek('2026-03-30', ctx.anchor_date, true)).toBe(5);
  });

  it('改期：原日消失、目标日出现，且不要求目标日命中周期规则', () => {
    const moved = routine({ ...linear, move_dates: { '2026-03-02': '2026-03-04' } });
    expect(expandRoutine(moved, '2026-03-02', ctx)).toBeNull();
    const inst = expandRoutine(moved, '2026-03-04', ctx);
    expect(inst?.moved_from).toBe('2026-03-02');
    expect(inst?.start_time).toBe('08:30');
  });

  it('只改这次：时长与地点换掉，周期规则不动', () => {
    const once = routine({ ...linear, overrides: { '2026-03-02': { end_time: '09:30', location: 'B101' } } });
    const inst = expandRoutine(once, '2026-03-02', ctx);
    expect(inst?.end_time).toBe('09:30');
    expect(inst?.location).toBe('B101');
    expect(inst?.overridden).toBe(true);
    expect(instanceMinutes(inst!)).toBe(60);
    expect(expandRoutine(once, '2026-03-16', ctx)?.end_time).toBe('10:05');
  });

  it('生效区间：学期外不展开', () => {
    const scoped = routine({ ...linear, start_date: '2026-03-16', end_date: '2026-07-10' });
    expect(expandRoutine(scoped, '2026-03-02', ctx)).toBeNull();
    expect(expandRoutine(scoped, '2026-07-13', ctx)).toBeNull();
  });

  it('底图文字编码是「每周 1（单周）」', () => {
    expect(describePattern(linear, ctx)).toBe('每周 1（单周）');
  });
});

describe('expandRoutine · 轮班模板（同一函数，零新代码）', () => {
  // 三班倒 4 周循环 = 三条 FREQ=WEEKLY;INTERVAL=4;BYDAY=工作日，起算日各错开一周
  const shiftFactory = (start: string, end: string, title: string, startDate: string) =>
    routine({
      title,
      category: 'shift',
      rrule: 'FREQ=WEEKLY;INTERVAL=4;BYDAY=MO,TU,WE,TH,FR',
      start_date: startDate,
      weekdays: [1, 2, 3, 4, 5],
      start_time: start,
      end_time: end,
    });

  const morning = shiftFactory('06:00', '14:00', '早班', '2026-03-02');
  const middle = shiftFactory('14:00', '22:00', '中班', '2026-03-09');
  const night = shiftFactory('22:00', '06:00', '夜班', '2026-03-16');
  const all = [morning, middle, night];

  const shiftOn = (date: string) =>
    all.map((r) => (expandRoutine(r, date, ctx) ? r.title : null)).filter(Boolean).join('|') || '休';

  it('第 1 周早、第 2 周中、第 3 周夜、第 4 周休、第 5 周回到早', () => {
    expect(shiftOn('2026-03-02')).toBe('早班');
    expect(shiftOn('2026-03-09')).toBe('中班');
    expect(shiftOn('2026-03-16')).toBe('夜班');
    expect(shiftOn('2026-03-23')).toBe('休');
    expect(shiftOn('2026-03-30')).toBe('早班');
  });

  it('周末不排班，工作日每天恰好一个班', () => {
    expect(shiftOn('2026-03-07')).toBe('休');
    expect(shiftOn('2026-03-08')).toBe('休');
    for (const date of ['2026-04-06', '2026-04-07', '2026-04-08', '2026-04-09', '2026-04-10']) {
      expect(shiftOn(date).split('|').length).toBe(1);
    }
  });

  it('跨午夜的夜班算 8 小时', () => {
    const inst = expandRoutine(night, '2026-03-16', ctx)!;
    expect(instanceMinutes(inst)).toBe(480);
  });

  it('轮班的周期标签是「每 4 周 MO、TU…FR」', () => {
    expect(describePattern(night, ctx)).toBe('每 4 周 MO、TU、WE、TH、FR');
  });
});

describe('expandRoutine · 通用 rrule 语法糖', () => {
  it('单双周等价于 INTERVAL=2', () => {
    const viaRrule = routine({ rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO', start_date: '2026-03-02', weekdays: [1] });
    expect(expandRoutine(viaRrule, '2026-03-02', ctx)).not.toBeNull();
    expect(expandRoutine(viaRrule, '2026-03-09', ctx)).toBeNull();
    expect(expandRoutine(viaRrule, '2026-03-16', ctx)).not.toBeNull();
  });

  it('每月第 2 个周二 = BYDAY=2TU', () => {
    const monthly = routine({ rrule: 'FREQ=MONTHLY;BYDAY=2TU', start_date: '2026-01-01' });
    expect(expandRoutine(monthly, '2026-01-13', ctx)).not.toBeNull();
    expect(expandRoutine(monthly, '2026-01-06', ctx)).toBeNull();
    expect(expandRoutine(monthly, '2026-02-10', ctx)).not.toBeNull();
    expect(describePattern(monthly, ctx)).toBe('每月 第2个TU');
  });

  it('COUNT 与 UNTIL 截断序列', () => {
    const counted = routine({ rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3', start_date: '2026-03-02', weekdays: [1] });
    expect(expandRoutine(counted, '2026-03-16', ctx)).not.toBeNull();
    expect(expandRoutine(counted, '2026-03-23', ctx)).toBeNull();
    const untilled = routine({ rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260316', start_date: '2026-03-02', weekdays: [1] });
    expect(expandRoutine(untilled, '2026-03-23', ctx)).toBeNull();
    expect(parseRrule('RRULE:FREQ=DAILY;INTERVAL=3')!.freq).toBe('DAILY');
  });

  it('归档的日常不再展开', () => {
    const archived = routine({ archived_at: '2026-06-01T00:00:00.000Z', weekdays: [1] });
    expect(expandRoutine(archived, '2026-06-08', ctx)).toBeNull();
  });
});

describe('底图冲突检测', () => {
  it('同日重叠标橙，首尾相接不算重叠', () => {
    const a = expandRoutine(routine({ title: 'A', weekdays: [1], start_time: '08:00', end_time: '10:00' }), '2026-03-02', ctx)!;
    const b = expandRoutine(routine({ title: 'B', weekdays: [1], start_time: '09:00', end_time: '09:30' }), '2026-03-02', ctx)!;
    const c = expandRoutine(routine({ title: 'C', weekdays: [1], start_time: '10:00', end_time: '11:00' }), '2026-03-02', ctx)!;
    expect([...findCollisions([a, b, c])].sort()).toEqual([a.routine_id, b.routine_id]);
  });
});

/** 11-24 用户：「有的计划不是按周或按月来的，如健身计划，练两天休一天」——周期要能按天走 */
describe('块状日循环（练两天休一天）', () => {
  const gym = routine({ title: '健身', weekdays: [], start_date: '2026-03-02', end_date: null, rrule: dayCycleRrule(2, 1) });

  it('连做 2 天休 1 天：从这条自己的起算日数起，与周几无关', () => {
    const hit = (d: string) => expandRoutine(gym, `2026-${d}`, ctx) !== null;
    expect(['03-02', '03-03', '03-04', '03-05', '03-06', '03-07', '03-08'].map(hit))
      .toEqual([true, true, false, true, true, false, true]);
  });

  it('开始那天可选：换个起算日就换个相位，早于起算日一格都不排', () => {
    const shifted = routine({ ...gym, start_date: '2026-03-03' });
    expect(expandRoutine(shifted, '2026-03-02', ctx)).toBeNull();
    expect(expandRoutine(shifted, '2026-03-03', ctx)).not.toBeNull();
    expect(expandRoutine(shifted, '2026-03-05', ctx)).toBeNull();          // 起算日往后数第 3 天正是休的那天
    expect(expandRoutine(shifted, '2026-03-06', ctx)).not.toBeNull();
  });

  it('不填结束就一直在；「到今天为止」之后本来该命中的那天也不再出现', () => {
    expect(expandRoutine(gym, '2027-05-03', ctx)).not.toBeNull();          // 427 天之后还在循环
    const stopped = routine({ ...gym, end_date: '2026-03-08' });
    expect(expandRoutine(stopped, '2026-03-08', ctx)).not.toBeNull();      // 关的那天还排得进去
    expect(expandRoutine(stopped, '2026-03-09', ctx)).toBeNull();          // 09 号本来是命中的
    expect(expandRoutine(gym, '2026-03-09', ctx)).not.toBeNull();
  });

  it('底图上写人话：连做 2 天休 1 天；隔天＝每 2 天；做 1 休 0＝每天', () => {
    expect(describePattern(gym, ctx)).toBe('连做 2 天休 1 天');
    expect(describePattern(routine({ ...gym, rrule: dayCycleRrule(1, 1) }), ctx)).toBe('每 2 天');
    expect(describePattern(routine({ ...gym, rrule: dayCycleRrule(1, 0) }), ctx)).toBe('每天');
  });

  it('dayCycleOf 只认从第 1 天连着的 ON=，其它写法不硬凑成"做几休几"', () => {
    expect(dayCycleOf('FREQ=DAILY;INTERVAL=3;ON=1,2')).toEqual({ work: 2, rest: 1 });
    expect(dayCycleOf('FREQ=DAILY;INTERVAL=3;ON=2,3')).toBeNull();
    expect(dayCycleOf('FREQ=WEEKLY;INTERVAL=4;BYDAY=MO')).toBeNull();
    expect(dayCycleOf(null)).toBeNull();
  });

  it('ON= 里有认不了的值就整个丢掉，退回"每 INTERVAL 天一次"而不是算半个循环', () => {
    const half = routine({ ...gym, rrule: 'FREQ=DAILY;INTERVAL=3;ON=1,x' });
    expect(parseRrule('FREQ=DAILY;INTERVAL=3;ON=1,x')!.on).toEqual([]);
    expect(expandRoutine(half, '2026-03-02', ctx)).not.toBeNull();
    expect(expandRoutine(half, '2026-03-03', ctx)).toBeNull();
  });
});
