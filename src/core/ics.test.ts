/**
 * ICS 导入（PRD §4.1 路径 ③）：日历文本 → 周期规则 → 去重预览。
 * 重点是「先让用户看见」：折行、时区、单双周、判重理由，都是导入框里要印出来的东西。
 */
import { describe, expect, it } from 'vitest';
import { auditIcs, buildIcs, eventToDraft, parseIcs, previewImport, reasonLabel, rruleWeekly } from './ics';
import { expandRoutine } from './routine';
import type { RoutineRow } from '../types';

const context = (anchor_date: string) => ({ anchor_date, week_starts_on_monday: 1 } as const);

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:math-1@jwc',
  'SUMMARY:高等数学 B',
  'LOCATION:三教 205',
  'DTSTART:20260302T083000',
  'DTEND:20260302T100000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU;INTERVAL=2',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:run-9@me',
  // 折行（续行以空格开头，接的是上一条的值）与 UTC 时间戳，教务/Google 导出都会出现
  'SUMMARY:晨跑五',
  ' 公里',
  'DTSTART:20260302T230000',
  'DURATION:PT45M',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:gym-z@me',
  'SUMMARY:健身',
  'DTSTART:20260303T220000Z',
  'DTEND:20260304T000000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const row = (over: Partial<RoutineRow>): RoutineRow => ({
  id: 'r_x', title: '高等数学 B', category: 'class', location: null, weekdays: [2], week_parity: 'odd',
  rrule: null, start_time: '08:30', end_time: '10:00', start_date: '2026-03-02', end_date: '2026-07-31',
  cancel_dates: [], move_dates: {}, overrides: {}, color: null, locked: 0, preset_id: null,
  source: 'manual', external_id: null, archived_at: null, created_at: '', updated_at: '', ...over,
});

/** feature-gap A3：导入后必须有核对层——冲突要标出来、写清和谁冲突，不能整批静默应用 */
/** feature-gap A3／J5：读不出来的行不能静默消失——少一节课就是迟到 */
describe('auditIcs（被丢掉的行要说得出原因）', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:ok1', 'SUMMARY:高等数学', 'DTSTART:20261123T080000', 'DTEND:20261123T094000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:bad1', 'SUMMARY:没有开始时间的一节', 'DTEND:20261123T100000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:bad2', 'DTSTART:20261124T140000', 'DTEND:20261124T153000', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('能读出来的照常进，读不出来的三行各有原因', () => {
    const kept = parseIcs(ics);
    const rej = auditIcs(ics);
    // parseIcs 对「没标题但有时间」的行是补一个占位名继续留，不丢——所以要单列出来让用户改名
    expect(kept.map(e => e.uid)).toEqual(['ok1', 'bad2']);
    expect(kept.find(e => e.uid === 'bad2')?.title).toBe('未命名日程');
    expect(rej.map(r => [r.uid, r.reason])).toEqual([['bad1', 'NO_START']]);
    expect(reasonLabel('NO_START')).toBe('没有开始时间');
  });

  it('一条都不漏：kept + rejected 覆盖全部 VEVENT 块', () => {
    const kept = parseIcs(ics);
    expect(kept.length + auditIcs(ics).length).toBe(3);
  });

  it('干净文件不该有丢弃行', () => {
    const clean = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', 'SUMMARY:班会', 'DTSTART:20261125T140000', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    expect(auditIcs(clean)).toEqual([]);
  });
});

describe('导入核对（A3 冲突标红）', () => {
  const ev = (uid: string, title: string, st: string, et: string) => ({
    uid, title, date: '2026-11-23', start_time: st, end_time: et,
    rrule: 'FREQ=WEEKLY;BYDAY=MO', location: null, category: 'class' as const,
  });

  it('同一星期几时段重叠 → 后一条标 conflict，并写明和谁撞', () => {
    const rows = previewImport([ev('a', '高数B', '08:00', '09:40'), ev('b', '线性代数', '09:00', '10:30')], [], context('2026-11-23'));
    expect(rows.map(r => r.status)).toEqual(['new', 'conflict']);
    expect(rows[1].with).toContain('高数B');
    expect(rows[1].why).toContain('重叠');
  });
  it('星期几不同就不算冲突（周三的课不该和周二的撞）', () => {
    const rows = previewImport([
      ev('a', '高数B', '08:00', '09:40'),
      { ...ev('b', '实验', '08:00', '09:40'), rrule: 'FREQ=WEEKLY;BYDAY=WE' },
    ], [], context('2026-11-23'));
    expect(rows.map(r => r.status)).toEqual(['new', 'new']);
  });
  it('时段前后相接（09:40 结束 / 09:40 开始）不算重叠', () => {
    const rows = previewImport([ev('a', '高数B', '08:00', '09:40'), ev('b', '英语', '09:40', '11:20')], [], context('2026-11-23'));
    expect(rows.every(r => r.status === 'new')).toBe(true);
  });
  it('完全同名同时段仍是 dup，不重复计入冲突', () => {
    const rows = previewImport([ev('a', '高数B', '08:00', '09:40'), ev('a2', '高数B', '08:00', '09:40')], [], context('2026-11-23'));
    expect(rows[1].status).toBe('dup');
  });
});

describe('往外写（A2 ICS 导出）', () => {
  it('每行不超过 75 字节，中文也要折', () => {
    const long = '摘要' + '了'.repeat(60) + '；带逗号,和分号;的标题';
    const ics = buildIcs([{ uid: 'u1', title: long, date: '2026-11-25', start_time: '08:00', end_time: '09:30' }]);
    const bytes = ics.split('\r\n').map(l => new TextEncoder().encode(l).length);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(75);
    expect(ics).toContain('\n ');
  });
  it('分号逗号反斜杠都转义，DTSTART 是本地浮点时间', () => {
    const ics = buildIcs([{ uid: 'u2', title: '高数 B;实验,第2周', date: '2026-11-25', start_time: '8:00', end_time: '09:30' }]);
    expect(ics).toContain('SUMMARY:高数 B\\;实验\\,第2周');
    expect(ics).toContain('DTSTART:20261125T080000');
    expect(ics).toContain('DTEND:20261125T093000');
  });
  it('挂上提前提醒的 VALARM；alarm 为空就不挂', () => {
    const a = buildIcs([{ uid: 'u3', title: '上课', date: '2026-11-25', start_time: '10:00', end_time: '11:00', alarm_min: 10 }]);
    const b = buildIcs([{ uid: 'u4', title: '自习', date: '2026-11-25', start_time: '10:00', end_time: '11:00', alarm_min: null }]);
    expect(a).toContain('BEGIN:VALARM');
    expect(a).toContain('TRIGGER:-PT10M');
    expect(b).not.toContain('VALARM');
  });
  it('周规律导出成 RRULE，单双周用 INTERVAL=2', () => {
    expect(rruleWeekly([3, 1], 'every')).toBe('FREQ=WEEKLY;BYDAY=MO,WE');
    expect(rruleWeekly([2], 'odd')).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU');
    const ics = buildIcs([{ uid: 'u5', title: '晚自习', date: '2026-11-23', start_time: '19:00', end_time: '21:00', rrule: rruleWeekly([1, 2, 3], 'every') }]);
    expect(ics).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE');
  });
});

describe('parseIcs', () => {
  const events = parseIcs(ICS);

  it('吃下折行与 CRLF，三条事件都在', () => {
    expect(events.map(e => e.title)).toEqual(['高等数学 B', '晨跑五公里', '健身']);
    expect(events[0].location).toBe('三教 205');
    expect(events[1].end_time).toBe('23:45');       // DURATION:PT45M 折在下一行
  });

  it('类目按标题词猜，认不出归 other', () => {
    expect(events.map(e => e.category)).toEqual(['class', 'habit', 'habit']);
  });

  it('带 Z 的按 UTC 解析后再换回本地钟点，不写成日历上的数字', () => {
    const utc = events[2];
    const expectLocal = new Date('2026-03-03T22:00:00Z');
    expect(Number(utc.start_time.slice(0, 2))).toBe(expectLocal.getHours());
    expect(utc.date).toBe(expectLocal.getFullYear() + '-' + String(expectLocal.getMonth() + 1).padStart(2, '0') + '-' + String(expectLocal.getDate()).padStart(2, '0'));
  });

  it('没 DTSTART 的事件丢掉，不编一个时间', () => {
    expect(parseIcs('BEGIN:VEVENT\r\nSUMMARY:忘了写时间\r\nEND:VEVENT')).toHaveLength(0);
  });
});

describe('eventToDraft', () => {
  it('INTERVAL=2 翻成单周，BYDAY 翻成周几', () => {
    const d = eventToDraft(parseIcs(ICS)[0], 20);
    expect(d.weekdays).toEqual([2]);
    expect(d.week_parity).toBe('odd');
    expect(d.source).toBe('ics');
    expect(d.external_id).toBe('math-1@jwc');
    expect(d.end_date).toBe('2026-07-20');
  });

  it('单次日程只在原日期展开，与账本周起始无关', () => {
    const d = eventToDraft(parseIcs(ICS)[1], 20);
    const ctx = context('2026-11-30');
    expect(d.rrule).toBeNull();
    expect(d.weekdays.length).toBe(1);
    expect([d.start_date, d.end_date]).toEqual(['2026-03-02', '2026-03-02']);
    expect(expandRoutine(d, '2026-03-02', ctx)?.title).toBe('晨跑五公里');
    expect(expandRoutine(d, '2026-03-09', ctx)).toBeNull();
  });
});

describe('previewImport', () => {
  const events = parseIcs(ICS);
  const ctx = context('2026-03-02');

  it('同名同时段判 dup，理由要说得出话', () => {
    const rows = previewImport(events, [row({})], ctx);
    expect(rows[0].status).toBe('dup');
    expect(rows[0].why).toBe('库里已有同名同时段的日常');
    expect(rows[1].status).toBe('new');
  });

  it('同一批里重复出现的第二条也算 dup', () => {
    const rows = previewImport([events[1], events[1]], [], ctx);
    expect(rows.map(r => r.status)).toEqual(['new', 'dup']);
    expect(rows[1].why).toBe('本批里重复出现');
  });

  it('只改地点不算新条目：判重键是标题＋起始时刻＋周几', () => {
    const rows = previewImport([events[0]], [row({ location: '三教 210' })], ctx);
    expect(rows[0].status).toBe('dup');
  });

  it('单次同名同钟点但分属不同日期，两次都可导入且互不冲突', () => {
    const appointment = { ...events[1], title: '看牙', date: '2026-12-03' };
    const next = { ...appointment, uid: 'other-visit', date: '2026-12-10' };
    const rows = previewImport([appointment, next], [], ctx);
    expect(rows.map(r => [r.status, r.occurrences])).toEqual([
      ['new', ['2026-12-03']], ['new', ['2026-12-10']],
    ]);
    expect(previewImport([next], [rows[0].draft], ctx)[0].status).toBe('new');
  });

  it('周期取消日期既不占预览位置，也不让单次事件被误标冲突', () => {
    const text = [
      'BEGIN:VEVENT', 'UID:review', 'SUMMARY:周会', 'DTSTART;TZID=Asia/Shanghai:20261203T100000',
      'DTEND;TZID=Asia/Shanghai:20261203T110000', 'RRULE:FREQ=WEEKLY;BYDAY=TH',
      'EXDATE;TZID=Asia/Shanghai:20261210T100000,', ' 20261217T100000',
      'EXDATE;VALUE=DATE:20261224', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:review', 'RECURRENCE-ID;TZID=Asia/Shanghai:20261231T100000', 'STATUS:CANCELLED', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:dentist', 'SUMMARY:看牙', 'DTSTART:20261210T100000', 'END:VEVENT',
    ].join('\n');
    const rows = previewImport(parseIcs(text), [], ctx);
    const [weekly, one] = rows;
    expect(auditIcs(text)).toEqual([]);
    expect(weekly.draft.cancel_dates).toEqual(['2026-12-10', '2026-12-17', '2026-12-24', '2026-12-31']);
    expect(weekly.occurrences).toEqual(['2026-12-03', '2027-01-07', '2027-01-14']);
    expect(expandRoutine(weekly.draft, '2026-12-10', ctx)).toBeNull();
    expect(one.status).toBe('new');
    expect(expandRoutine(one.draft, '2026-12-10', ctx)?.title).toBe('看牙');
  });

  it('单次改期和原周期共用 UID 时，原日期跳过，补上的那场只出现一次', () => {
    const text = [
      'BEGIN:VEVENT', 'UID:review', 'RECURRENCE-ID:20261210T230000', 'SUMMARY:周会改时间',
      'DTSTART:20261211T230000', 'DTEND:20261212T003000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:review', 'SUMMARY:周会', 'DTSTART:20261203T230000',
      'RRULE:FREQ=WEEKLY;BYDAY=TH', 'END:VEVENT',
    ].join('\r\n');
    const [replacement, weekly] = previewImport(parseIcs(text), [], ctx);
    expect([replacement.status, weekly.status]).toEqual(['new', 'new']);
    expect(replacement.draft.end_time).toBe('00:30');
    expect(replacement.occurrences).toEqual(['2026-12-11']);
    expect(expandRoutine(weekly.draft, '2026-12-10', ctx)).toBeNull();
    expect(expandRoutine(weekly.draft, '2026-12-17', ctx)?.title).toBe('周会');
  });
});
