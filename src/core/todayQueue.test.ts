import { expect, it } from 'vitest';
import type { PlanPriority, PlanSlotRow } from '../types';
import { arrange, matches, pending, waitingDays, type QueueItem } from './todayQueue';

const opts = { date: '2026-12-21', wall: '2026-12-21', now: 930, cut: 4, free: 30, pins: [], order: [], batch: 0 };
const row = (id: string, priority: PlanPriority = 'normal', extra: Partial<QueueItem> = {}): QueueItem => ({
  slot: { id, priority, start_time: null, minutes: null }, title: id, due: null, age: 0, misses: 0, shifts: 0, ...extra,
});
const many = Array.from({length: 20}, (_, i) => row('事项' + i));
const ids = (rows: QueueItem[]) => rows.map(r => r.slot.id);

it('推荐、余下待办互斥，长清单中每条都有机会轮换出现', () => {
  const seen = new Set<string>();
  for (let batch = 0; batch < 8; batch++) {
    const { picks, rest, visible, canRotate } = arrange(many, { ...opts, batch });
    expect(picks).toHaveLength(3);
    expect(canRotate).toBe(true);
    expect(visible).toHaveLength(5);
    expect(new Set(ids([...picks, ...rest]))).toEqual(new Set(ids(many)));
    ids(picks).forEach(id => seen.add(id));
  }
  expect(seen.size).toBe(many.length);
  expect(ids(arrange(many, opts).picks)).not.toEqual(ids(arrange(many, { ...opts, date:'2026-12-22' }).picks));
});

it('紧急事项超过三个时余下仍然直接可见，固定置顶优先', () => {
  const urgent = [...many.map(r => row(r.title, 'must')), row('今天截止', 'normal', { due: opts.wall })];
  const { picks, rest, visible } = arrange([row('置顶'), ...urgent], { ...opts, pins:['置顶'] });
  expect(ids(picks).slice(0,2)).toEqual(['置顶','今天截止']);
  expect(visible).toEqual(rest);
});

it('已完成、已主动判没做、取消和已顺延都不再推荐，部分完成仍可继续', () => {
  const decided = { signal:'explicit_confirm', note:'', value:1, strength:'strong' as const };
  for (const bucket of ['done','early','overrun','excluded','dropped','shifted','missed'] as const) {
    expect(pending({bucket,evidence:[decided]})).toBe(false);
  }
  expect(pending({bucket:'partial',evidence:[decided]})).toBe(true);
  expect(pending({bucket:'missed',evidence:[]})).toBe(true);
  const closed = row('完成', 'must', {item:{bucket:'done',evidence:[]}});
  expect(arrange([closed, ...many], {...opts, pins:['完成']}).sorted).not.toContain(closed);
});

it('优先保留重点和久未处理的事项，普通顺延不会被当成反复没做', () => {
  const old = row('搁置', 'normal', {age:8, shifts:4});
  expect(matches(old, 'missed')).toBe(false);
  expect(matches(old, 'old')).toBe(true);
  const rows = [...many, row('必须','must'), row('重要','important'), old];
  expect(ids(arrange(rows, opts).picks)).toEqual(['必须','重要','搁置']);
  expect(ids(arrange(rows, {...opts,batch:1}).picks).slice(0,2)).toEqual(['必须','重要']);
});

it('凌晨跨日时按账本日判断即将开始，未到点的安排不提前推荐', () => {
  const soon = row('凌晨'), later = row('更晚','must');
  soon.slot.start_time = '00:10'; later.slot.start_time = '02:00';
  const { picks, visible } = arrange([...many, later, soon], {...opts,now:1430});
  expect(picks[0]).toBe(soon);
  expect(visible).toContain(later);
});

it('优先给空档装得下的事，同级提前与正在计时都生效', () => {
  const fit = row('小事');
  fit.slot.minutes = 15;
  expect(arrange([...many,fit], opts).picks[0]).toBe(fit);
  const { picks, visible } = arrange(many,{...opts,order:['事项9'],active:'事项12'});
  expect(picks[0].title).toBe('事项9');
  expect(visible).toContain(many[12]);
});

it('沿排期链计算等待天数，进展会重新计时，新建同名计划不追溯', () => {
  const base: PlanSlotRow = {id:'p1',task_id:'t',date:'2026-12-10',start_time:null,end_time:null,minutes:null,
    planned_mode:'list',routine_id:null,due_hint:null,source:'manual',confirmed:1,created_at:'',updated_at:''};
  const middle = {...base,id:'p2',date:'2026-12-16',shifted_from_id:base.id};
  const last = {...base,id:'p3',date:opts.date,shifted_from_id:middle.id};
  expect(waitingDays(last,[base,middle],[])).toBe(11);
  expect(waitingDays(last,[base,middle],['2026-12-19','2026-12-23'])).toBe(2);
  expect(waitingDays({...last,shifted_from_id:undefined},[base,middle],[])).toBe(0);
});
