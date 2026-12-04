/**
 * 日常写入层（db/routine.ts）：模板带入与收起、自然语言建规则、改期只动这一次。
 * 断言的都是用户在页面上看得见的事实——套两次不产生副本、换模板不动他自己录的日常。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { addDays } from '../core/date';
import { parseIcs, previewImport } from '../core/ics';
import { expandRoutine } from '../core/routine';
import { TEMPLATES, templateById } from '../core/templates';
import type { RoutineContext, RoutineRow } from '../types';
import { all, clearAll, get, put, settingGet } from './db';
import {
  applyTemplate, archiveRoutine, draftFromTemplate, moveInstance,
  parseRoutineNL, retireTemplate, saveCalendarImport, saveRoutine, semesterEnd,
} from './routine';

const ANCHOR = '2026-03-02';               // 周一，学期第 1 周
const ctx: RoutineContext = { anchor_date: ANCHOR, week_starts_on_monday: 1 };
const campus = templateById('campus_uni')!;
const rota = templateById('shift_rota')!;

const row = (over: Partial<RoutineRow> = {}): RoutineRow => ({
  id: 'r_test', title: '测试日常', category: 'other', location: null,
  weekdays: [1], week_parity: 'all', rrule: null, start_time: '08:00', end_time: '09:00',
  start_date: ANCHOR, end_date: semesterEnd(ANCHOR, 20), cancel_dates: [], move_dates: {},
  overrides: {}, color: null, locked: 0, preset_id: null, source: 'manual', external_id: null,
  archived_at: null, created_at: '', updated_at: '', ...over,
});

const hitOn = async (id: string, date: string): Promise<boolean> => {
  const r = await get('routine', id);
  return r != null && expandRoutine(r, date, ctx) != null;
};

describe('修正旧版导入', () => {
  it('同 UID 预览可修正单次日期和缺失停开，保存及撤销保留自定义信息', async () => {
    const single = row({ id: 'old-one', title: '我改过的看牙', source: 'ics', external_id: 'dentist', weekdays: [4], location: '我的诊所备注' });
    const weekly = row({ id: 'old-weekly', title: '我的周会', source: 'ics', external_id: 'weekly',
      start_date: '2026-12-03', end_date: '2027-04-22', weekdays: [4],
      rrule: 'FREQ=WEEKLY;BYDAY=TH', cancel_dates: ['2026-12-24'] });
    await put('routine', single);
    await put('routine', weekly);
    const events = parseIcs([
      'BEGIN:VEVENT', 'UID:dentist', 'SUMMARY:看牙', 'DTSTART:20261203T080000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:weekly', 'SUMMARY:周会', 'DTSTART:20261203T080000',
      'RRULE:FREQ=WEEKLY;BYDAY=TH', 'EXDATE:20261210T080000', 'END:VEVENT',
    ].join('\r\n'));
    const changes = previewImport(events, await all('routine'), ctx);
    expect(changes.map(change => change.status)).toEqual(['update', 'update']);
    expect(await get('routine', single.id)).toEqual(single);
    const revert = await saveCalendarImport(changes);
    expect(await get('routine', single.id)).toMatchObject({
      title: single.title, location: single.location, start_date: '2026-12-03', end_date: '2026-12-03',
    });
    expect(await hitOn(single.id, '2026-12-03')).toBe(true);
    expect(await hitOn(single.id, '2026-12-10')).toBe(false);
    expect(await hitOn(weekly.id, '2026-12-10')).toBe(false);
    expect((await get('routine', weekly.id))?.cancel_dates).toEqual(['2026-12-10', '2026-12-24']);
    expect(previewImport(events, await all('routine'), ctx).map(change => change.status)).toEqual(['dup', 'dup']);
    expect(await revert()).toBe(true);
    expect(await get('routine', single.id)).toEqual(single);
    expect(await get('routine', weekly.id)).toEqual(weekly);
  });

  it('预览后旧日程被修改时拒绝整批保存，已选新增也不留下', async () => {
    const previous = row({ id: 'edited' });
    await put('routine', previous);
    const edited = { ...previous, title: '刚改过' };
    await put('routine', edited);
    const added = row({ id: 'new-calendar' });
    await expect(saveCalendarImport([{ draft: added }, { draft: { ...previous, title: '更早的预览' }, previous }])).rejects.toThrow();
    expect(await get('routine', added.id)).toBeUndefined();
    expect(await get('routine', edited.id)).toEqual(edited);
  });
});

// 模板与规则写入只碰 routine/settings：清库比灌种子更干净，条数也不会随演示数据漂移

describe('draftFromTemplate', () => {
  it('写了 RRULE 的模板不补 weekdays：轮班靠 INTERVAL=4 自己转', () => {
    const d = draftFromTemplate(rota.routines[0], ANCHOR, rota.id);
    expect(d.weekdays).toEqual([]);
    expect(d.rrule).toContain('INTERVAL=4');
    expect(d.preset_id).toBe('shift_rota');
    expect(d.source).toBe('preset');
    expect(d.locked).toBe(1);
  });

  it('start_offset 把早/中/夜错到循环的第 1、2、3 周', () => {
    const [早, 中, 夜] = rota.routines.map(r => draftFromTemplate(r, ANCHOR, rota.id));
    expect(早.start_date).toBe(ANCHOR);
    expect(中.start_date).toBe(addDays(ANCHOR, 7));
    expect(夜.start_date).toBe(addDays(ANCHOR, 14));
    expect(夜.end_time).toBe('07:00');       // 跨午夜照原样存，展开时回绕
  });

  it('weeks 决定生效末端，不是无限远', () => {
    const d = draftFromTemplate(rota.routines[0], ANCHOR, rota.id);
    expect(d.end_date).toBe(addDays(ANCHOR, 8 * 7));
    expect(expandRoutine(d, addDays(ANCHOR, 8 * 7 + 1), ctx)).toBeNull();
  });
});

describe('applyTemplate / retireTemplate', () => {
  beforeEach(async () => { await clearAll(); });

  it('带入 8 条并记下锚点：模板不是藏在代码里的 if (campus)', async () => {
    const res = await applyTemplate(campus, ANCHOR);
    expect(res.added).toHaveLength(8);
    expect(res.skipped).toEqual([]);
    expect((await all('routine')).length).toBe(8);
    expect(await settingGet('anchor_date')).toBe(ANCHOR);
    expect(await settingGet('active_template')).toBe('campus_uni');
    expect(await settingGet('template_weeks')).toBe('20');
    const p = await get('preset', 'campus_uni');
    expect(JSON.parse(p!.params_json).template).toBe('campus_uni');
  });

  it('带入模板只动 active_template：kb 子层可见性从此只有这一个键（11-24 删了「人群」这一维）', async () => {
    await applyTemplate(campus, ANCHOR);
    expect(await settingGet('active_template')).toBe(campus.id);
    expect(await settingGet('active_preset')).toBeNull();      // 这个键已经不存在了
  });

  it('同一模板套第二次不产生副本，skipped 报出标题', async () => {
    await applyTemplate(campus, ANCHOR);
    const count = (await all('routine')).length;
    const again = await applyTemplate(campus, ANCHOR);
    expect(again.added).toEqual([]);
    expect(again.skipped).toEqual(campus.routines.map(r => r.title));
    expect((await all('routine')).length).toBe(count);
  });

  it('撤掉底图后能重新铺：判同只看还没归档的行（用户：铺下底图删了之后不能再铺那个底图）', async () => {
    await applyTemplate(campus, ANCHOR);
    expect(await retireTemplate('campus_uni')).toBe(8);
    expect(await settingGet('active_template')).toBeNull();   // 收干净了就不该再谎报「铺着哪份」
    const again = await applyTemplate(campus, ANCHOR);
    expect(again.added).toHaveLength(8);
    expect(again.skipped).toEqual([]);
    expect(await settingGet('active_template')).toBe('campus_uni');
    const rows = await all('routine');
    expect(rows.filter(r => r.preset_id === 'campus_uni')).toHaveLength(16);   // 收起那 8 条的账还在，能被指到
    expect(rows.filter(r => r.preset_id === 'campus_uni' && !r.archived_at)).toHaveLength(8);
  });

  it('换模板只收起模板带入的日常，用户自己录的不动，也不删行', async () => {
    await applyTemplate(campus, ANCHOR);
    await put('routine', row({ id: 'r_mine', title: '我自己录的晚自习' }));
    expect(await retireTemplate('campus_uni')).toBe(8);
    const rows = await all('routine');
    expect(rows.filter(r => r.preset_id === 'campus_uni').every(r => r.archived_at != null)).toBe(true);
    expect(rows.find(r => r.id === 'r_mine')!.archived_at).toBeNull();
    expect(rows.filter(r => r.preset_id === 'campus_uni')).toHaveLength(8);   // 收起不是删除：账还指得到它们
    expect(await hitOn('r_mine', ANCHOR)).toBe(true);
  });

  it('retire 只动指定模板：套轮班后再收校园，轮班还在跑', async () => {
    await applyTemplate(campus, ANCHOR);
    await applyTemplate(rota, ANCHOR);
    await retireTemplate('campus_uni');
    expect((await all('routine')).filter(r => r.preset_id === 'shift_rota').every(r => !r.archived_at)).toBe(true);
  });

  it('每个模板带入的日常在未来 4 周至少命中一天：模板不能是死规则', async () => {
    const days = Array.from({ length: 28 }, (_, i) => addDays(ANCHOR, i));
    const dead: string[] = [];
    for (const tpl of TEMPLATES) {
      await clearAll();
      const res = await applyTemplate(tpl, ANCHOR, 8);
      for (const draft of res.added) {
        if (!days.some(d => expandRoutine(draft, d, ctx) != null)) dead.push(tpl.id + ' / ' + draft.title);
      }
    }
    expect(dead).toEqual([]);
  });
});

describe('parseRoutineNL', () => {
  it('一句话里的并列星期按完整列表保存，标题不保留星期', () => {
    const d = parseRoutineNL('每周一、三、五 19:30 健身 60分钟', ANCHOR).draft!;
    expect(d.weekdays).toEqual([1, 3, 5]);
    expect(d.title).toBe('健身');
  });

  it('「每周三晚 7 点半健身 90 分钟」→ 周三 19:30–21:00，标题只剩事情', () => {
    const r = parseRoutineNL('每周三晚 7 点半健身 90 分钟', ANCHOR);
    expect(r.ok).toBe(true);
    const d = r.draft!;
    expect(d.weekdays).toEqual([3]);
    expect(d.start_time).toBe('19:30');
    expect(d.end_time).toBe('21:00');
    expect(d.title).toBe('健身');
    expect(d.category).toBe('habit');
  });

  it('「每天」铺满一周七天，不是只命中锚点那天', () => {
    const d = parseRoutineNL('每天 8 点晨读', ANCHOR).draft!;
    expect(d.weekdays).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(d.title).toBe('晨读');
    expect(d.start_time).toBe('08:00');
    expect(d.end_time).toBe('09:00');
  });

  it('「工作日」「周末」各有默认周几集合', () => {
    expect(parseRoutineNL('工作日 9 点上课', ANCHOR).draft!.weekdays).toEqual([1, 2, 3, 4, 5]);
    expect(parseRoutineNL('周末 10 点社团训练', ANCHOR).draft!.weekdays).toEqual([6, 7]);
  });

  it('单双周读成 parity，不读成「两周才一次」', () => {
    const d = parseRoutineNL('隔周周五 14:00 组会', ANCHOR).draft!;
    expect(d.weekdays).toEqual([5]);
    expect(d.week_parity).toBe('odd');
    expect(d.category).toBe('meeting');
    expect(d.title).toBe('组会');
  });

  it('12 小时制换算：下午 2 点半是 14:30，早上 7 点还是 07:00', () => {
    expect(parseRoutineNL('每天下午 2 点半开会', ANCHOR).draft!.start_time).toBe('14:30');
    expect(parseRoutineNL('每天早上 7 点跑步', ANCHOR).draft!.start_time).toBe('07:00');
  });

  it('时长单位：1.5 小时折成 90 分钟', () => {
    const d = parseRoutineNL('每周六 09:00 实验 1.5 小时', ANCHOR).draft!;
    expect(d.end_time).toBe('10:30');
    expect(d.title).toBe('实验');
  });

  it('剥不出标题时退回原话，不写「未命名日常」', () => {
    expect(parseRoutineNL('每周一 8 点', ANCHOR).draft!.title).toBe('每周一 8 点');
  });

  it('没说周期、没说几点各自拒掉，理由要说人话', () => {
    expect(parseRoutineNL('健身', ANCHOR).why).toContain('周期');
    expect(parseRoutineNL('每周三健身', ANCHOR).why).toContain('几点');
    expect(parseRoutineNL('周三 90 点', ANCHOR).ok).toBe(false);
  });

  it('「练两天休一天 晚7点健身」读成按天循环，标题里不剩周期话', () => {
    const r = parseRoutineNL('练两天休一天 晚7点健身', ANCHOR);
    expect(r.ok).toBe(true);
    const d = r.draft!;
    expect(d.rrule).toBe('FREQ=DAILY;INTERVAL=3;ON=1,2');
    expect(d.weekdays).toEqual([]);                 // 按天循环不看周几，两套规则不同时说话
    expect(d.title).toBe('健身');
    expect(d.end_date).toBeNull();                   // 一句话里没说哪天停，就不预置结束日
  });

  it('隔天与每 N 天都算读出来了；「每天」仍走全周（老口径不动）', () => {
    expect(parseRoutineNL('隔天 早7点游泳', ANCHOR).draft!.rrule).toBe('FREQ=DAILY;INTERVAL=2;ON=1');
    expect(parseRoutineNL('每3天 10:00 交报表', ANCHOR).draft!.rrule).toBe('FREQ=DAILY;INTERVAL=3');
    const d = parseRoutineNL('每天 8 点晨读', ANCHOR).draft!;
    expect([d.rrule, d.weekdays]).toEqual([null, [1, 2, 3, 4, 5, 6, 7]]);
  });

  it('按天循环真的按天展开：起算日 3-02 起，3-04 空着，3-05 又有', () => {
    const d = parseRoutineNL('练两天休一天 晚7点健身', ANCHOR).draft!;
    const hit = (date: string) => expandRoutine(d, date, ctx) !== null;
    expect([hit('2026-03-02'), hit('2026-03-03'), hit('2026-03-04'), hit('2026-03-05')]).toEqual([true, true, false, true]);
  });

  it('「每月 1 号」不假装成每周：拒掉并指路 RRULE', () => {
    const r = parseRoutineNL('每月 1 号 19:00 还信用卡', ANCHOR);
    expect(r.ok).toBe(false);
    expect(r.why).toContain('MONTHLY');
  });
});

describe('moveInstance / archiveRoutine', () => {
  beforeEach(async () => { await clearAll(); });

  it('改期只动这一次：原格消失、目标格出现，规则字段没被改写', async () => {
    await put('routine', row({}));
    const to = addDays(ANCHOR, 1);
    const revert = await moveInstance('r_test', ANCHOR, to);
    expect(await hitOn('r_test', ANCHOR)).toBe(false);
    expect(await hitOn('r_test', to)).toBe(true);
    const after = await get('routine', 'r_test');
    expect(after!.weekdays).toEqual([1]);
    expect(after!.move_dates).toEqual({ [ANCHOR]: to });
    await revert();
    expect(await hitOn('r_test', ANCHOR)).toBe(true);
  });

  it('停开这一次让底图消失，撤销后回来', async () => {
    await put('routine', row({}));
    const r = await get('routine', 'r_test');
    await put('routine', { ...r!, cancel_dates: [ANCHOR] });
    expect(await hitOn('r_test', ANCHOR)).toBe(false);
    expect(await hitOn('r_test', addDays(ANCHOR, 7))).toBe(true);
  });

  it('归档的日常不再展开，撤销还原整行', async () => {
    await put('routine', row({}));
    const revert = await archiveRoutine('r_test');
    expect(await hitOn('r_test', ANCHOR)).toBe(false);
    await revert();
    expect((await get('routine', 'r_test'))!.archived_at).toBeNull();
    expect(await hitOn('r_test', ANCHOR)).toBe(true);
  });

  it('saveRoutine 只刷 updated_at，不改 id 与周期', async () => {
    await put('routine', row({ updated_at: '2020-01-01T00:00:00.000Z' }));
    const saved = await saveRoutine(row({ title: '改了名字' }));
    expect(saved.id).toBe('r_test');
    expect(saved.title).toBe('改了名字');
    expect(saved.updated_at).not.toBe('2020-01-01T00:00:00.000Z');
    expect((await all('routine')).filter(r => r.id === 'r_test')).toHaveLength(1);
  });
});
