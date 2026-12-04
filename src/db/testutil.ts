/**
 * 测试公用装配（不在被测产品代码里，UI 与生产构建都不引用它）。
 * 三个套件都要同一句「种子 + KB + 把昨天及以前结账」，各自抄一遍迟早会漂移成三种数据状态。
 */
import { readFileSync } from 'node:fs';
import type { KbJson } from '../kb/loader';
import { installKb } from '../kb/loader';
import { seedDemo } from './demo';
import { all, clearAll, del } from './db';
import { addDays } from '../core/date';
import { invalidateRollups, settleDay } from './diff';
import { ensureDetectors } from './insight';

/** 真知识库：判据的词表与类目一律从 docs/kb/dist/kb.json 取，测试不另写一份 */
export function kbJson(): KbJson {
  return JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8')) as KbJson;
}

/** 灌一遍干净种子 + KB + 探测器登记 */
export async function seedFresh(): Promise<void> {
  await clearAll();
  await seedDemo(true);
  await installKb(true, kbJson());
  await ensureDetectors();
}

/** 结账只由用户触发：默认场景是「这段时间都结过账」 */
export async function settleThrough(from: string, to: string): Promise<number> {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    await settleDay(d, { confirm: true });
    n++;
  }
  return n;
}

/**
 * 把一段日期的账退回「没结过」：报告页的留白得有办法造出来。
 * 种子现在自带结账，测试再靠「种子恰好没写」来演示空白周，就只是在测种子的顺序。
 */
export async function unsettleRange(from: string, to: string): Promise<void> {
  const aspects = await all('metric_aspect');
  for (let d = from; d <= to; d = addDays(d, 1)) {
    await del('diff_report', d);
    await del('metric_bucket', ['day', d]);
    for (const a of aspects) if (a.scope === 'day' && a.bucket_start === d) await del('metric_aspect', [a.scope, a.bucket_start, a.aspect]);
    await invalidateRollups(d);
  }
}
