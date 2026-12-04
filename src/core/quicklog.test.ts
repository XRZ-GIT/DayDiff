import { describe, expect, it } from 'vitest';
import { parseQuick, planTarget, quickPreviewLabel } from './quicklog';

describe('补记时段解析（PRD §4.3 路径 2）', () => {
  it('「下午2-4点 复习英语」读成 14:00-16:00，事名留住', () => {
    const p = parseQuick('下午2-4点 复习英语');
    expect([p.mode, p.start_min, p.end_min, p.minutes, p.text]).toEqual(['range', 840, 960, 120, '复习英语']);
    expect(p.raw_time).toBe('下午2-4点');
  });

  it('24 小时制直读，冒号全半角都行', () => {
    expect(parseQuick('14:00-15:30 高数复习').minutes).toBe(90);
    expect(parseQuick('14：00-15:30 高数复习').start_min).toBe(840);
  });

  it('中文数字与「三点半」', () => {
    const p = parseQuick('下午三点半到五点 组会');
    expect([p.start_min, p.end_min, p.text]).toEqual([930, 1020, '组会']);
  });

  it('跨日的「22:00-01:00」不算成负时长', () => {
    const p = parseQuick('22:00-01:00 赶周报');
    expect([p.start_min, p.end_min, p.minutes]).toEqual([1320, 1500, 180]);
  });

  it('「下午」只写一次也管到后半（「下午2-4点」不是 2:00-4:00）；没写前缀就按字面小时', () => {
    expect([parseQuick('下午3-4点 看书').start_min, parseQuick('下午3-4点 看书').end_min]).toEqual([900, 960]);
    expect([parseQuick('3-4点 看书').start_min, parseQuick('3-4点 看书').end_min]).toEqual([180, 240]);
  });

  it('「刚才40分钟」贴到当下，结束时间取 5 分钟对齐', () => {
    const p = parseQuick('刚才40分钟 回邮件', 613);   // 10:13 → 记到 10:10，往前推 40 分钟
    expect([p.mode, p.minutes, p.anchored]).toEqual(['duration', 40, true]);
    expect([p.end_min, p.start_min]).toEqual([610, 570]);
    expect(p.text).toBe('回邮件');
  });

  it('凌晨的「刚才」可以跨午夜，模糊时段和估时也能一起用于排期', () => {
    const p = parseQuick('刚才 30 分钟核对原稿', 5);
    expect([p.start_min, p.end_min, p.minutes]).toEqual([1415, 5, 30]);
    expect(planTarget('下午 整理合同 30分钟', '2026-11-28')).toMatchObject({
      title: '整理合同', minutes: 30, due_hint: '下午', start_time: null,
    });
  });

  it('只说时长、没说落点时不编时段', () => {
    const p = parseQuick('40 分钟 复习英语');
    expect([p.mode, p.minutes, p.start_min, p.end_min]).toEqual(['duration', 40, null, null]);
  });

  it('「1 小时 20 分钟」两种单位一起读', () => {
    expect(parseQuick('刚才1小时20分钟 修电脑', 720).minutes).toBe(80);
  });

  it('只有一个钟点：给开始、承认缺时长，而不是兜一个默认值', () => {
    const p = parseQuick('晚上9点 跑步');
    expect([p.mode, p.start_min, p.end_min]).toEqual(['range', 1260, null]);
    expect(p.why).toContain('还缺结束或时长');
    expect(quickPreviewLabel(p)).toBe('21:00 起（还缺时长）');
  });

  it('哪天＋大概时候也算读出来了：明天下午给窗口，不编时长', () => {
    const p = parseQuick('明天下午 开会', undefined, '2026-11-24');   // 周二
    expect([p.mode, p.day_offset, p.window?.label, p.text]).toEqual(['window', 1, '下午', '开会']);
    expect([p.window?.from, p.window?.to]).toEqual([780, 1080]);
    expect(p.minutes).toBeNull();
    expect(quickPreviewLabel(p)).toContain('没定具体时长');
  });

  it('有确切钟点时窗口让位给钟点，但日期要留住（明天下午两点开会）', () => {
    const p = parseQuick('明天下午两点开会', undefined, '2026-11-24');
    expect([p.mode, p.day_offset, p.start_min, p.window, p.text]).toEqual(['range', 1, 840, null, '开会']);
  });

  it('周X 按参照日折算成最近的那一天；今晚的时段藏在日期词里', () => {
    expect(parseQuick('周五交报告', undefined, '2026-11-24').day_offset).toBe(3);   // 周二→周五
    expect(parseQuick('周五交报告', undefined, '2026-11-27').day_offset).toBe(0);   // 就是今天
    expect(parseQuick('下周一例会', undefined, '2026-11-27').day_offset).toBe(3);   // 周五说的下周一＝三天后
    const p = parseQuick('今晚 小组讨论', undefined, '2026-11-24');
    expect([p.mode, p.day_offset, p.window?.label, p.text]).toEqual(['window', 0, '晚上', '小组讨论']);
  });

  it('昨天说的是过去：日期负偏移留给补记，不许当成今天', () => {
    const p = parseQuick('昨天帮室友修电脑 40分钟', 600, '2026-11-24');
    expect([p.day_offset, p.minutes, p.text]).toEqual([-1, 40, '帮室友修电脑']);
  });

  it('完全没写时间：原文一个字都不丢，并把缺什么说清楚', () => {
    const p = parseQuick('帮室友修电脑');
    expect([p.mode, p.text]).toEqual(['none', '帮室友修电脑']);
    expect(p.why).toContain('没读到时间');
    expect(p.why).not.toBe('无法识别');
    expect(quickPreviewLabel(p)).toContain('手动填');
  });

  it('时间写法从文案里剥掉后不留标点残渣', () => {
    expect(parseQuick('，下午2-4点、复习英语 ').text).toBe('复习英语');
  });

  it('预览标签是人话，不是秒数', () => {
    expect(quickPreviewLabel(parseQuick('下午2-4点 复习英语'))).toBe('14:00–16:00');
    expect(quickPreviewLabel(parseQuick('刚才40分钟 回邮件', 600))).toBe('40 分钟　09:20–10:00');
  });

  it('解析出来的小时必须合法，越界就承认读不出，不写成 25:00', () => {
    expect(parseQuick('下午25点 看书').mode).toBe('none');
    const p = parseQuick('下午11点到12点 看书');      // 23:00–24:00，第二半继承「下午」
    expect([p.mode, p.start_min, p.end_min, p.minutes]).toEqual(['range', 1380, 1440, 60]);
    expect(quickPreviewLabel(p)).toBe('23:00–00:00');
  });
});

describe('planTarget：一句话决定排到哪一天哪一格（design §2「排一件事」）', () => {
  const REF = '2026-11-24';

  it('说了起止就是区间，日期跟着「明天」走', () => {
    expect(planTarget('明天下午两点到三点开班会', REF))
      .toMatchObject({ title: '开班会', date: '2026-11-25', start_time: '14:00', end_time: '15:00', minutes: null });
  });

  it('只说钟点就只钉钟点：不编结束时间，也不编时长', () => {
    expect(planTarget('下午两点开会', REF))
      .toMatchObject({ date: REF, start_time: '14:00', end_time: null, minutes: null });
  });

  it('只说多久没说几点：时长带走，钟点留空', () => {
    expect(planTarget('复习高数 40分钟', REF))
      .toMatchObject({ title: '复习高数', date: REF, start_time: null, end_time: null, minutes: 40 });
  });

  it('「明天下午」这种没钟点的说法：哪一格都不落，只把时段名留给提示行', () => {
    expect(planTarget('明天下午开会', REF))
      .toMatchObject({ date: '2026-11-25', start_time: null, end_time: null, minutes: null, due_hint: '下午' });
  });

  it('什么时间都没说就不给落点，由页面当前日决定', () => {
    expect(planTarget('开会', REF)).toBeNull();
    expect(planTarget('', REF)).toBeNull();
  });

  it('跨过午夜写成 00:00，轴按次日零点收（不是负数）', () => {
    expect(planTarget('下午11点到12点赶论文', REF))
      .toMatchObject({ start_time: '23:00', end_time: '00:00' });
  });
});

describe('截止说法：这两天／周内／周五前／3号前（用户 11-26「这两天要完成的事该怎么处理」）', () => {
  const R = '2026-11-24';    // 周二
  it('这两天：截止明天，落点还在这天', () => {
    const p = planTarget('这两天把报销单交了', R);
    expect([p?.date, p?.due_date, p?.title]).toEqual(['2026-11-24', '2026-11-25', '把报销单交了']);
  });

  it('周内：数到本周日，下周内再往后一周', () => {
    expect(planTarget('周内交选课系统', R)?.due_date).toBe('2026-11-29');
    expect(planTarget('下周内交选课系统', R)?.due_date).toBe('2026-12-06');
  });

  it('周X前：往后找最近那个周X，说了「下」就跳下周', () => {
    expect(planTarget('周五前给家里回电话', R)?.due_date).toBe('2026-11-27');
    expect(planTarget('下周五前给家里回电话', R)?.due_date).toBe('2026-12-04');
  });

  it('X号前：本月还没过就本月，已经过了就下月', () => {
    expect(planTarget('28号前交报告', R)?.due_date).toBe('2026-11-28');
    expect(planTarget('3号前交报告', R)?.due_date).toBe('2026-12-03');
  });

  it('识别不同长度的期限和完整日期，截止当天仍可办', () => {
    expect(planTarget('3天内把报告写完', R)).toMatchObject({ title: '把报告写完', due_date: '2026-11-26', deadline_only: true });
    expect(planTarget('二十天内提交材料', R)).toMatchObject({ title: '提交材料', due_date: '2026-12-13', deadline_only: true });
    expect(planTarget('12月15日前交报告', R)).toMatchObject({ title: '交报告', due_date: '2026-12-15', deadline_only: true });
    expect(planTarget('2027年1月5日前续办证件', R)?.due_date).toBe('2027-01-05');
    expect(planTarget('送回样书 2027-01-05前', R)?.due_date).toBe('2027-01-05');
    expect(planTarget('1月5日前交材料', R)?.due_date).toBe('2027-01-05');
    expect(planTarget('2月30日前交材料', R)?.due_date ?? null).toBeNull();
    expect(planTarget('本周内交材料', '2026-11-29')?.due_date).toBe('2026-11-29');
  });

  it('截止期限按日历日期计算，明确的执行日期仍单独保留', () => {
    expect(planTarget('1天内交报告', R, '2026-11-25'))
      .toMatchObject({ date: '2026-11-24', due_date: '2026-11-25', deadline_only: true });
    const both = planTarget('明天下午做初稿，12月15日前交', R);
    expect(both).toMatchObject({ date: '2026-11-25', due_date: '2026-12-15', due_hint: '下午' });
    expect(both?.deadline_only).toBeUndefined();
  });

  it('截止词要从事名里去掉，别留下「周五前交报表」', () => {
    expect(planTarget('周五前交报表', R)?.title).toBe('交报表');
  });

  it('说了钟点就照钟点排，不因为带了「前」字改日期', () => {
    const p = planTarget('明天下午两点开会', R);
    expect([p?.date, p?.start_time, p?.due_date]).toEqual(['2026-11-25', '14:00', null]);
  });

  it('预览行要能把读到的截止说法还给人看', () => {
    expect(quickPreviewLabel(parseQuick('周五前交报表', undefined, R))).toContain('周五前');
  });
});
