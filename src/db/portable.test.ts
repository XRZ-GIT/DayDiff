// 备份/恢复的自证：本地优先意味着「用户唯一的数据出口」，所以往返必须逐表等量、坏文件必须一个字都不写。
import { beforeAll, describe, expect, it } from 'vitest';
import { all, asSlot, clearAll, count, get, settingGet, settingSet } from './db';
import { dayView, purgeSlot } from './day';
import { recomputeConfirmedDays, reportItems, settleDay } from './diff';
import { planNewTask } from './task';
import { seedDemo } from './demo';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { SNAPSHOT_VERSION, backupFilename, buildCsv, buildSnapshot, parseSnapshot, readRecoverySnapshot, restoreSnapshot, snapshotJson } from './portable';

async function tableCounts(): Promise<Record<string, number>> {
  const names = ['routine', 'task', 'plan_slot', 'log_entry', 'outcome', 'lexicon', 'aspect', 'setting'] as const;
  const out: Record<string, number> = {};
  for (const n of names) out[n] = await count(n);
  return out;
}

describe('CSV 出口（feature-gap B1）', () => {
  beforeAll(async () => { await clearAll(); await seedDemo(true); });

  const section = (lines: string[], name: string): number => {
    const i = lines.indexOf('# ' + name);
    let n = 0;
    for (let k = i + 2; k < lines.length && lines[k] !== '' && !lines[k].startsWith('# '); k += 1) n += 1;
    return n;
  };

  it('三段表头齐全，各段行数与库里该月的条数一一对得上', async () => {
    const lines = (await buildCsv('2026-11-01', '2026-11-30')).split('\r\n');
    expect(lines.filter(l => l.startsWith('# '))).toEqual(['# log_entry', '# plan_slot', '# diff_report']);
    const [logs, slots, reports] = await Promise.all([all('log_entry'), all('plan_slot'), all('diff_report')]);
    const inMonth = (xs: { date: string }[]): number => xs.filter(x => x.date >= '2026-11-01' && x.date <= '2026-11-30').length;
    expect(section(lines, 'log_entry')).toBe(inMonth(logs));
    expect(section(lines, 'plan_slot')).toBe(inMonth(slots));
    expect(section(lines, 'diff_report')).toBe(inMonth(reports));
  });

  it('引号成对：备注里有逗号或引号也不会把列冲开', async () => {
    const csv = await buildCsv('2026-01-01', '2026-12-31');
    expect(csv.split('\r\n').every(l => ((l.match(/"/g) || []).length % 2) === 0)).toBe(true);
    expect(csv.split('\r\n')[1]).toBe('"date","start_time","end_time","minutes","task","kind","source","note"');
  });
});

describe('备份与恢复', () => {
  beforeAll(async () => {
    await clearAll();
    await seedDemo(true);
  });

  it('导出→清空→恢复：逐表行数回到原样', async () => {
    const snap = await buildSnapshot();
    const before = await tableCounts();
    expect(snap.counts.plan_slot).toBe(before.plan_slot);
    expect(snap.version).toBe(SNAPSHOT_VERSION);

    await clearAll();
    expect(await count('plan_slot')).toBe(0);

    const res = await restoreSnapshot(snap);
    expect(await tableCounts()).toEqual(before);
    expect(res.total).toBe(Object.values(snap.counts).reduce((a, b) => a + b, 0));
    expect(res.skipped).toEqual([]);
  });

  it('恢复旧备份时补齐顺延关联，更新旧账后不再把顺延当成没做', async () => {
    const day = '2027-07-01';
    const next = '2027-07-02';
    await installKb(true, kbJson());
    const { slot } = await planNewTask({ title: '整理合同附件' }, day);
    const { report, result } = await settleDay(day, { confirm: true });
    const target = asSlot({ ...slot!, id: 'legacy-target', date: next, shifted_from_id: slot!.id });
    const snapshot = await buildSnapshot();
    const legacyReport = { ...report, items_json: JSON.stringify(result.items.map(item => item.plan_slot_id === slot!.id
      ? { ...item, bucket: 'shifted', outcome: 'missed' } : item)) };
    await restoreSnapshot({ ...snapshot, rows: { ...snapshot.rows,
      plan_slot: [...snapshot.rows.plan_slot, target],
      diff_report: snapshot.rows.diff_report.map(row => (row as { date: string }).date === day ? legacyReport : row),
    } });
    expect((await get('plan_slot', slot!.id))?.shifted_to_date).toBe(next);
    expect((await get('diff_report', day))?.needs_recompute).toBe(true);
    await purgeSlot(target.id);
    expect((await dayView(day, day)).list_rows.some(row => row.slot.id === slot!.id)).toBe(false);
    expect(await recomputeConfirmedDays(day, day)).toBe(1);
    const { items, metrics } = reportItems((await get('diff_report', day))!);
    expect(items.find(item => item.plan_slot_id === slot!.id)).toMatchObject({ bucket: 'shifted', outcome: 'shifted', shifted_to: next });
    expect(metrics.missed_cnt).toBe(result.metrics.missed_cnt);
  });

  it('恢复回来的底图还能展开：种子不是靠内存活着的', async () => {
    const routines = await all('routine');
    expect(routines.length).toBeGreaterThan(0);
    expect((await all('plan_slot')).some(s => s.uq_key && s.date)).toBe(true);
  });

  it('备份不含本机模型密钥，旧文件里的密钥也不会导入', async () => {
    await settingSet('llm_key', 'fixture-secret');
    const snapshot = await buildSnapshot();
    expect(snapshotJson(snapshot)).not.toContain('fixture-secret');
    expect(await settingGet('llm_key')).toBe('fixture-secret');
    const legacy = { ...snapshot, rows: { ...snapshot.rows,
      setting: [...snapshot.rows.setting, { key: 'llm_key', value: 'fixture-old-secret' }],
    } };
    await restoreSnapshot(legacy);
    expect(await settingGet('llm_key')).toBeNull();
  });

  it('坏文件说清发生了什么 + 下一步（design §8.4）', () => {
    expect(() => parseSnapshot('{ 这不是 JSON')).toThrow(/重新导出/);
    expect(() => parseSnapshot(JSON.stringify({ app: 'TickTick', rows: {} }))).toThrow(/别的应用/);
    expect(() => parseSnapshot(JSON.stringify({ app: 'DayDiff', version: 99, rows: {} }))).toThrow(/先更新/);
  });

  it('缺少或损坏的日报明细在预览和覆盖前都会被拒绝，老备份仍可预览', async () => {
    const original = await buildSnapshot();
    const row = (await all('diff_report'))[0];
    const previous = await readRecoverySnapshot();
    for (const change of [{ items_json: undefined }, { items_json: '{}' }, { items_json: '[null]' },
      { unplanned_json: '[' }, { metrics_json: '{}' }]) {
      const damaged = { ...original, rows: { ...original.rows, diff_report: [{ ...row, ...change }] } };
      expect(() => parseSnapshot(snapshotJson(damaged))).toThrow(/对账明细.*有损坏/);
      await expect(restoreSnapshot(damaged, undefined, true)).rejects.toThrow(/对账明细.*有损坏/);
    }
    expect((await buildSnapshot()).rows).toEqual(original.rows);
    expect(await readRecoverySnapshot()).toEqual(previous);
    const { item_planned_cnt, item_done_cnt, item_own_cnt, item_settled_cnt, ...oldMetrics } = JSON.parse(row.metrics_json);
    const oldBackup = { ...original, rows: { ...original.rows, diff_report: [{ ...row, metrics_json: JSON.stringify(oldMetrics) }] } };
    expect(parseSnapshot(snapshotJson(oldBackup)).counts.diff_report).toBe(1);
  });

  it('唯一索引冲突时整批回滚，原数据一个字都没被改', async () => {
    const snap = await buildSnapshot();
    const before = await tableCounts();
    const first = (snap.rows.plan_slot as { id: string }[])[0];
    const clash = { ...first, id: first.id + '_x' };   // 主键不同、uq_key 相同——只有这种才算重复排期
    const dup = { ...snap, rows: { ...snap.rows, plan_slot: [first, clash] } };
    await expect(restoreSnapshot(dup as never)).rejects.toThrow();
    expect(await tableCounts()).toEqual(before);
  });

  it('预览的数量来自实际记录，确认后保留可恢复的上一份账本', async () => {
    const original = await buildSnapshot();
    await settingSet('llm_key', 'private-key');
    const incoming = parseSnapshot(snapshotJson({ ...original, counts: { task: 999 }, rows: { setting: [], task: [] } }));
    expect(incoming.counts.task).toBe(0);
    expect(await count('task')).toBe(original.counts.task);
    await restoreSnapshot(incoming, undefined, true);
    expect(await count('task')).toBe(0);
    const recovery = await readRecoverySnapshot();
    expect(recovery?.counts.task).toBe(original.counts.task);
    expect(snapshotJson(await buildSnapshot())).not.toContain('backup_before_restore');
    expect(snapshotJson(recovery!)).not.toContain('private-key');
    await restoreSnapshot(recovery!, undefined, true);
    expect(await count('task')).toBe(original.counts.task);
    expect((await readRecoverySnapshot())?.counts.task).toBe(0);
  });

  it('文件名带日期：多次导出不会互相覆盖', () => {
    expect(backupFilename('2026-11-24')).toBe('daydiff-backup-2026-11-24.json');
    expect(snapshotJson({ app: 'DayDiff', version: 1, exported_at: 'x', kb_version: '3', counts: {}, rows: {} }).length).toBeGreaterThan(10);
  });

  it('同主键和同复合主键的重复记录都会拒绝，恢复失败后原账及恢复点仍在', async () => {
    const original = await buildSnapshot();
    const recovery = await readRecoverySnapshot();
    for (const [name, row] of [['task', { id: 'duplicate' }], ['reminder_fire', { rule_id: 'rule', fire_date: '2026-11-28' }]] as const) {
      const duplicate = { ...original, rows: { [name]: [row, row] } };
      expect(() => parseSnapshot(snapshotJson(duplicate))).toThrow(/重复/);
      await expect(restoreSnapshot(duplicate, undefined, true)).rejects.toThrow();
      expect((await buildSnapshot()).rows).toEqual(original.rows);
      expect(await readRecoverySnapshot()).toEqual(recovery);
    }
  });
});
