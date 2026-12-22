import { beforeEach, expect, it } from 'vitest';
import { openDB } from 'idb';
import {
  constraintHistory, constraintOverview, constraintPeriod, createConstraint, endConstraint,
  recordConstraintEvent, removeConstraintEvent, renameConstraint,
} from './constraint';
import { DB_NAME, closeDb, count, dropDatabase, getDb, settingGet, settingSet } from './db';
import { buildCsv, buildSnapshot, parseSnapshot, restoreSnapshot, snapshotJson } from './portable';
import { reportYears } from './report';

const day = '2026-12-07';
const tomorrow = '2026-12-08';
const start = new Date(2026, 11, 7, 8);

beforeEach(dropDatabase);

it('每次记录有独立标识，按日切入账，并发计数及撤销互不覆盖', async () => {
  await settingSet('day_cut_hour', '5');
  const { row } = (await createConstraint('  不喝可乐  ', start))!;
  const beforeCut = new Date(2026, 11, 8, 4, 59);
  const atCut = new Date(2026, 11, 8, 5);
  const [undoA, undoB] = await Promise.all([
    recordConstraintEvent(row.id, beforeCut), recordConstraintEvent(row.id, beforeCut),
  ]);
  await recordConstraintEvent(row.id, atCut);
  expect(await constraintOverview(day, false)).toMatchObject([{ title: '不喝可乐', today: 2, total: 3 }]);
  expect(await constraintOverview(tomorrow, false)).toMatchObject([{ today: 1, total: 3 }]);
  const history = await constraintHistory(row.id, 10);
  expect(history.map(event => event.date)).toEqual([tomorrow, day, day]);
  expect(new Set(history.map(event => event.id)).size).toBe(3);
  await undoA!();
  await undoA!();
  expect(await constraintOverview(day, false)).toMatchObject([{ today: 1, total: 2 }]);
  await undoB!();
  expect(await constraintPeriod(day, day)).toMatchObject([{ count: 0 }]);
  expect(await constraintPeriod(tomorrow, tomorrow)).toMatchObject([{ count: 1 }]);
  expect(await Promise.all([count('plan_slot'), count('log_entry'), count('outcome'), count('diff_report')])).toEqual([0, 0, 0, 0]);
});

it('结束后停止记次并保留历史，改名、结束和移除误记均可撤销', async () => {
  const { row } = (await createConstraint('不喝可乐', start))!;
  await recordConstraintEvent(row.id, start);
  const [event] = await constraintHistory(row.id, 1);
  const undoRename = await renameConstraint(row.id, '少喝可乐');
  const undoEnd = await endConstraint(row.id, start);
  expect(await recordConstraintEvent(row.id, start)).toBeNull();
  expect(await endConstraint(row.id, start)).toBeNull();
  expect(await constraintOverview(day, false)).toEqual([]);
  expect(await constraintOverview(day, true)).toMatchObject([{ end_date: day, total: 1 }]);
  expect(await constraintPeriod(day, day)).toMatchObject([{ title: '少喝可乐', count: 1 }]);
  expect(await constraintPeriod(tomorrow, tomorrow)).toEqual([]);
  const undoRemove = await removeConstraintEvent(event.id);
  expect(await constraintHistory(row.id, 1)).toEqual([]);
  await undoRemove!();
  await undoRename!();
  await undoEnd!();
  expect(await constraintHistory(row.id, 1)).toEqual([event]);
  expect(await constraintOverview(day, false)).toMatchObject([{ title: '不喝可乐', end_date: null, total: 1 }]);
});

it('撤销新增不会删除已有记录的约束', async () => {
  const unused = (await createConstraint('不喝可乐', start))!;
  await unused.revert();
  expect(await count('long_constraint')).toBe(0);
  const used = (await createConstraint('不喝可乐', start))!;
  await recordConstraintEvent(used.row.id, start);
  await used.revert();
  expect(await constraintOverview(day, false)).toMatchObject([{ total: 1 }]);
});

it('快照能完整恢复约束并拒绝孤立事件，CSV 按账本日导出', async () => {
  const { row } = (await createConstraint('不喝「可乐」', start))!;
  await recordConstraintEvent(row.id, start);
  await endConstraint(row.id, start);
  const snapshot = parseSnapshot(snapshotJson(await buildSnapshot()));
  const damaged = { ...snapshot, rows: { ...snapshot.rows, long_constraint: [] } };
  expect(() => parseSnapshot(snapshotJson(damaged))).toThrow(/所属约束/);
  await expect(restoreSnapshot(damaged)).rejects.toThrow(/所属约束/);
  expect(await count('constraint_event')).toBe(1);
  await restoreSnapshot(snapshot);
  expect(await constraintOverview(day, true)).toMatchObject([{ title: row.title, total: 1, end_date: day }]);
  expect(await buildCsv(day, day)).toContain('# constraint_event\r\n"date","occurred_at","constraint_id","title"\r\n"' + day + '"');
  expect(await buildCsv(tomorrow, tomorrow)).not.toContain('# constraint_event');

  const { long_constraint: _rules, constraint_event: _events, ...legacyRows } = snapshot.rows;
  const legacy = parseSnapshot(snapshotJson({ ...snapshot, version: 1, rows: legacyRows }));
  await restoreSnapshot(legacy, undefined, true);
  expect(await constraintOverview(day, true)).toEqual([]);
  expect(await settingGet('llm_key')).toBeNull();
});

it('数据库 v2 升级时保留已有数据并创建约束表，历史年份可在报告选择', async () => {
  const legacy = await openDB(DB_NAME, 2, {
    upgrade(db) { db.createObjectStore('setting', { keyPath: 'key' }); },
  });
  await legacy.put('setting', { key: 'day_cut_hour', value: '6' });
  legacy.close();
  const db = await getDb();
  expect(db.version).toBe(3);
  expect(await settingGet('day_cut_hour')).toBe('6');
  const { row } = (await createConstraint('十年前的约束', new Date(2016, 0, 2, 6)))!;
  expect(await recordConstraintEvent(row.id, start)).toBeTypeOf('function');
  expect(await reportYears(day)).toContain('2016');
  await closeDb();
});
