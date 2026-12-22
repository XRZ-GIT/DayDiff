import { expect, it } from 'vitest';
import { clockRange, freeRanges, overlaps, readEntry, snap, suggestions, timelineScale } from './timeline';

const plan = (input: string) => readEntry(input, '2026-12-21','2026-12-21', 930, 4,'plan');
const log = (input: string) => readEntry(input, '2026-12-21','2026-12-21', 930, 4,'log');
it('按点击位置吸附刻度，折叠后的坐标可以还原', () => {
  expect(snap(986)).toBe(990);
  for (const expanded of [true, false]) {
    const scale = timelineScale([{start: 900,end: 960}],4,800,expanded);
    for (let i = scale.start; i <= scale.end; i++) expect(scale.minute(scale.offset(i))).toBeCloseTo(i);
    expect(scale.folds.every(f => !overlaps(f,{start:900,end:960}))).toBe(true);
  }
});
it('合并交叉占用，保留刚好放得下的空档和紧邻边界', () => {
  const blocks = [{start: 570,end: 620},{start: 560,end:600},{start:670,end:750}];
  expect(freeRanges(blocks,555,810)).toEqual([{start:555,end:560},{start:620,end:670},{start:750,end:810}]);
  expect(suggestions(blocks,555,810,50)).toEqual([{start:620,end:670},{start:750,end:800}]);
  expect(overlaps(blocks[0], {start:620,end:645})).toBe(0);
});
it('解析刚才、上午时段、半小时后与明天下午', () => {
  expect(log('刚才看书40分钟')).toMatchObject({title:'看书', start:890,minutes:40});
  expect(log('早上9点到11点写论文')).toMatchObject({title:'写论文',start:540,minutes:120});
  expect(plan('半小时后开会')).toMatchObject({title:'开会',start:960,minutes:null});
  expect(plan('明天下午三点取快递')).toMatchObject({date:'2026-12-22',start:900,title:'取快递',minutes:null});
});
it('晚上与睡前只给出可供选择的窗口', () => {
  expect(plan('晚上跑步一小时')).toMatchObject({title:'跑步',minutes:60,window:{from:1080}});
  expect(plan('睡前背单词20分钟')).toMatchObject({title:'背单词',minutes:20,window:{from:1320}});
});
it('午夜前后遵循日切，跨日实录不算未来排期', () => {
  expect(clockRange('23:30','00:30',4)).toEqual({start:1410,end:1470});
  expect(readEntry('刚才看书40分钟','2026-12-20','2026-12-21',15,4,'log')).toMatchObject({date:'2026-12-20',start:1415,minutes:40});
  expect(readEntry('明天下午三点取快递','2026-12-20','2026-12-21',15,4,'plan')).toMatchObject({date:'2026-12-22',start:900});
  expect(readEntry('半小时后开会','2026-12-20','2026-12-21',225,4,'plan')).toMatchObject({date:'2026-12-21',start:255});
});

it('日期词自带的下午与晚上作用于单点、区间和用时', () => {
  expect(plan('今晚8点跑步')).toMatchObject({ start:1200, title:'跑步' });
  expect(plan('今天下午三点开会')).toMatchObject({ date:'2026-12-21', start:900 });
  expect(plan('明晚八点打球')).toMatchObject({ date:'2026-12-22', start:1200 });
  expect(log('昨晚9点到10点散步')).toMatchObject({ date:'2026-12-20', start:1260, minutes:60 });
  expect(log('昨天晚上九点看书一小时')).toMatchObject({ start:1260, minutes:60 });
});
it('相对日期以手机日历为基准，无日期才跟随浏览页', () => {
  const future = (t: string) => readEntry(t,'2026-12-22','2026-12-21',930,4,'plan');
  expect(future('明天九点开会').date).toBe('2026-12-22');
  expect(future('今天十点开会').date).toBe('2026-12-21');
  expect(future('十点开会').date).toBe('2026-12-22');
});
it('相对开始时间和实际安排时长分别提取', () => {
  expect(plan('半小时后跑步30分钟')).toMatchObject({title:'跑步', start:960, minutes:30});
  expect(plan('20分钟后看书一小时')).toMatchObject({title:'看书',start:950,minutes:60});
});
