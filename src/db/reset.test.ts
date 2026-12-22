import { beforeEach, expect, it, vi } from 'vitest';
import { createConstraint, recordConstraintEvent } from './constraint';
import { all, count, dropDatabase, settingGet, settingSet } from './db';
import { buildSnapshot, readRecoverySnapshot, restoreSnapshot } from './portable';
import { resetToExamples } from './reset';

beforeEach(dropDatabase);

it('用相对当前日期的示例替换整个旧账本，重置两次也不会重复', async () => {
  const now = new Date(2026, 11, 9, 3, 30);
  await settingSet('day_cut_hour', '0');
  await settingSet('llm_key', 'test-key');
  const { row } = (await createConstraint('旧的约束', now))!;
  await recordConstraintEvent(row.id, now);

  const before = await buildSnapshot();
  await resetToExamples(now);
  const recovery = await readRecoverySnapshot();
  expect(recovery?.rows).toEqual(before.rows);
  expect(JSON.stringify(recovery)).not.toContain('test-key');
  expect(await count('long_constraint')).toBe(0);
  expect(await count('constraint_event')).toBe(0);
  expect(await settingGet('llm_key')).toBeNull();
  expect(await settingGet('day_cut_hour')).toBe('4');
  expect((await all('plan_slot')).map(plan => plan.date)).toEqual(Array(3).fill('2026-12-08'));
  expect((await all('task')).filter(row => row.deadline_tracked).map(row => row.due_date).sort())
    .toEqual(['2026-12-11', '2026-12-18']);

  const tasks = await all('task');
  await resetToExamples(now);
  expect(await all('task')).toEqual(tasks);
  expect(await count('routine')).toBe(1);
  await restoreSnapshot(recovery!, undefined, true);
  expect((await buildSnapshot()).rows).toEqual(before.rows);
});

it('保存恢复点时磁盘空间不足，整次重置回滚', async () => {
  await createConstraint('原账本约束');
  const original = await buildSnapshot();
  const put = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, row, key) {
    if (this.name === 'setting' && row.key === 'backup_before_restore') throw new DOMException('full', 'QuotaExceededError');
    return put.call(this, row, key);
  });
  try { await expect(resetToExamples()).rejects.toThrow('full'); }
  finally { spy.mockRestore(); }
  expect((await buildSnapshot()).rows).toEqual(original.rows);
});
