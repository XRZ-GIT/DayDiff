/**
 * 日常与模板的写入（PRD §4.1 录入路径 ①②③④）。
 * 模板只预置一批 routine + anchor_date，换模板不动历史数据（A9）：
 * 旧日常标 archived_at 而不是删掉，桶账与实录还指得到它们。
 */
import type { IsoDate, RoutineRow } from '../types';
import type { ScenarioTemplate, TemplateRoutine } from '../core/templates';
import { addDays, diffDays, weekdayOf } from '../core/date';
import { dayCycleRrule, expandRoutine } from '../core/routine';
import { all, del, get, put, settingGet, settingSet, transact } from './db';

const nid = () => 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const nowIso = () => new Date().toISOString();

export function draftFromTemplate(r: TemplateRoutine, anchor: string, tplId: string): RoutineRow {
  const start = r.start_offset ? addDays(anchor, r.start_offset) : anchor;
  return {
    id: nid(), title: r.title, category: r.category, location: r.location ?? null,
    // 写了 RRULE 就不看 weekdays：轮班的「4 周循环」只有 rrule 表达得下
    weekdays: r.weekdays ?? (r.rrule ? [] : [weekdayOf(start)]),
    week_parity: r.week_parity ?? 'all', rrule: r.rrule ?? null,
    start_time: r.start_time, end_time: r.end_time,
    start_date: start, end_date: addDays(start, Math.max(1, r.weeks) * 7),
    cancel_dates: [], move_dates: {}, overrides: {},
    color: null, locked: r.locked ?? 0, preset_id: tplId, source: 'preset',
    external_id: null, archived_at: null, created_at: nowIso(), updated_at: nowIso(),
  };
}

export interface ApplyResult { added: RoutineRow[]; skipped: string[]; anchor: IsoDate; weeks: number }

/** 同一模板重复套用不产生副本：按「标题 + 起始时刻 + 周几」判同（只看还活着的那些） */
export async function applyTemplate(tpl: ScenarioTemplate, anchor: string, weeks = tpl.default_weeks): Promise<ApplyResult> {
  // 归档掉的行不参与判同：删除是软删（archived_at），把它们算进来就变成
  // 「铺了 → 撤掉 → 再铺」每次都整批跳过，屏上只剩一句「早就铺过了」（11-24 用户反馈）。
  const existing = (await all('routine')).filter(r => !r.archived_at);
  const key = (r: Pick<RoutineRow, 'title' | 'start_time' | 'weekdays'>) =>
    r.title.replace(/\s+/g, '') + '|' + r.start_time + '|' + [...r.weekdays].sort((a, b) => a - b).join('');
  const have = new Set(existing.map(key));
  const added: RoutineRow[] = [];
  const skipped: string[] = [];
  for (const r of tpl.routines) {
    const draft = draftFromTemplate(r, anchor, tpl.id);
    if (have.has(key(draft))) { skipped.push(r.title); continue; }
    have.add(key(draft));
    await put('routine', draft);
    added.push(draft);
  }
  await settingSet('anchor_date', anchor);
  // active_template 是 kb 子层可见性的唯一键：铺了哪份底图就多认哪一层的词，用户不必先说自己是谁
  await settingSet('active_template', tpl.id);
  await settingSet('template_weeks', String(weeks));
  await put('preset', {
    id: tpl.id, name: tpl.label, applied_at: nowIso(),
    params_json: JSON.stringify({ anchor_date: anchor, weeks, template: tpl.id }),
  });
  return { added, skipped, anchor, weeks };
}

/** 换模板：只把上一个模板带入的日常收起来，用户自己录的不动（A9「换场景不用换工具」） */
export async function retireTemplate(tplId: string): Promise<number> {
  const rows = await all('routine');
  const hit = rows.filter(r => r.preset_id === tplId && !r.archived_at);
  for (const r of hit) await put('routine', { ...r, archived_at: nowIso(), updated_at: nowIso() });
  // 底图撤干净了就不许再声称「现在铺的是哪份」：这一维决定认哪一层的词，
  // 留着旧值等于认一份已经不存在的底图，设置页与日常页还会因此各说一套。
  const stillLaid = (await all('routine')).some(r => !r.archived_at && r.preset_id);
  if (!stillLaid && (await settingGet('active_template'))) await del('setting', 'active_template');
  return hit.length;
}

export async function saveRoutine(row: RoutineRow): Promise<RoutineRow> {
  const out = { ...row, updated_at: nowIso() };
  await put('routine', out);
  return out;
}

export async function saveCalendarImport(changes: readonly { draft: RoutineRow; previous?: RoutineRow }[]): Promise<() => Promise<boolean>> {
  await transact(['routine'], 'readwrite', async tx => {
    const routines = tx.objectStore('routine');
    for (const { draft, previous } of changes) {
      if (previous) {
        if (JSON.stringify(await routines.get(draft.id)) !== JSON.stringify(previous)) throw new Error('日程刚刚改过');
        await routines.put(draft);
      } else {
        if (draft.external_id) {
          const matching = await routines.index('by_external').getAll(['ics', draft.external_id]);
          if (matching.some(row => !row.archived_at)) throw new Error('这个事件已导入');
        }
        await routines.add(draft);
      }
    }
  });
  return () => transact(['routine'], 'readwrite', async tx => {
    const routines = tx.objectStore('routine');
    for (const { draft } of changes) {
      if (JSON.stringify(await routines.get(draft.id)) !== JSON.stringify(draft)) return false;
    }
    for (const { draft, previous } of changes) {
      if (previous) await routines.put(previous);
      else await routines.delete(draft.id);
    }
    return true;
  });
}

export async function archiveRoutine(id: string): Promise<() => Promise<void>> {
  const row = await get('routine', id);
  if (!row) return async () => {};
  const before = { ...row };
  await put('routine', { ...row, archived_at: nowIso(), updated_at: nowIso() });
  return async () => { await put('routine', before); };
}

/** 改期：把某个日期的这一格挪到另一天（底图跟着 move_dates 走，不改规则本身） */
export async function moveInstance(id: string, from: IsoDate, to: IsoDate): Promise<() => Promise<void>> {
  const { before, after } = await transact(['routine', 'setting', 'diff_report'], 'readwrite', async tx => {
    const store = tx.objectStore('routine');
    const row = await store.get(id);
    const settings = tx.objectStore('setting');
    const ctx = {
      anchor_date: (await settings.get('anchor_date'))?.value || row?.start_date || from,
      week_starts_on_monday: (await settings.get('week_starts_on_monday'))?.value === '0' ? 0 as const : 1 as const,
    };
    const reports = tx.objectStore('diff_report');
    const occurrence = row && expandRoutine(row, from, ctx);
    if (!row || from === to || (await reports.get(from))?.confirmed_at || (await reports.get(to))?.confirmed_at ||
      !occurrence) throw new Error('这条日程当前无法改期。');
    if (expandRoutine(row, to, ctx)) throw new Error('目标日期已有同一日程，已保留原来的安排。');
    const source = occurrence.moved_from ?? from;
    const move_dates = { ...row.move_dates, [source]: to };
    if (to === source) delete move_dates[source];
    const next = { ...row, move_dates, updated_at: nowIso() };
    const target = expandRoutine(next, to, ctx);
    if (!target || (target.moved_from ?? to) !== source) throw new Error('目标日期超出日程范围，已保留原来的安排。');
    await store.put(next);
    return { before: row, after: next };
  });
  return () => transact(['routine', 'diff_report'], 'readwrite', async tx => {
    const store = tx.objectStore('routine');
    if (JSON.stringify(await store.get(id)) !== JSON.stringify(after)) return;
    const reports = tx.objectStore('diff_report');
    if ((await reports.get(from))?.confirmed_at || (await reports.get(to))?.confirmed_at) return;
    await store.put(before);
  });
}

/** 自然语言建日常：「每周三晚 7 点半健身 90 分钟」——规则解析，不调模型 */
export interface NlResult { ok: boolean; draft?: RoutineRow; why?: string }

const WEEKDAY_WORDS: [RegExp, number][] = [
  [/周一|星期一|礼拜一|周天?一/, 1], [/周二|星期二|礼拜二/, 2], [/周三|星期三|礼拜三/, 3],
  [/周四|星期四|礼拜四/, 4], [/周五|星期五|礼拜五/, 5], [/周六|星期六|礼拜六/, 6], [/周日|星期天|星期七|礼拜天/, 7],
];
const CAT_WORDS: [RegExp, RoutineRow['category']][] = [
  [/课|上课|讲座|研讨/, 'class'], [/组会|例会|会议|开会/, 'meeting'], [/值班|夜班|早班|中班|轮班/, 'shift'],
  [/健身|跑步|游泳|瑜伽|锻炼|背单词/, 'habit'], [/通勤|地铁|班车/, 'commute'], [/接|送|孩子|家长/, 'family'],
];

/**
 * 标题只留「事情本身」：周期、钟点、时长都已经变成规则字段，留在标题里底图就成一串噪声。
 * 剥干净了就用原话兜底——宁可让用户在自己打的字上改，也不要一个「未命名日常」。
 */
const NL_PERIOD = /每[周天月日]?|天天|[单双隔]周|工作日|周末/g;
const NL_WEEKDAYS = /(?:周|星期|礼拜)[一二三四五六日天七](?:\s*[、，,和与及]\s*(?:周|星期|礼拜)?[一二三四五六日天七](?![点时月号]))+/g;
const WEEKDAY_TOKENS = '一二三四五六日';
/** 钟点必须带单位才剥：光剥数字会把「晨跑五公里」剥成「里」 */
const NL_TIME = /(?:晚上|傍晚|夜里|清晨|凌晨|上午|下午|中午|早上|早|晚)?\s*(?:\d{1,2}|[一二三四五六七八九十两])\s*(?:[:：]\s*\d{2}|点半|点|时)(?:半|整)?/g;
const NL_DUR = /\d{1,3}(?:\.\d)?\s*(?:分钟|小时|min|h)/gi;

/** 按天循环的说法。RFC 5545 表达不了"练两天休一天"，所以写出来的是本地扩展 ON=（见 core/routine:dayCycleRrule） */
const NL_DAYCYCLE = /(?:练|做|跑|游|学|背|运动)?\s*([零一二两三四五六七八九十\d]+)\s*天(?:里|内)?[^，。;；\s]{0,3}?(?:[做练跑学背])?\s*([零一二两三四五六七八九十\d]*)\s*天?\s*(?:休|歇|休息)\s*([零一二两三四五六七八九十\d]+)\s*天|隔\s*([一二两三四五六七八九十\d]+)?\s*天|每\s*([零一二两三四五六七八九十\d]+)\s*天/g;

const CN: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const asNum = (t: string | undefined): number | null => (t == null ? null : /^\d+$/.test(t) ? Number(t) : CN[t] ?? null);

/**
 * 「练两天休一天」「隔天」「每 3 天」→ 日循环规则（11-24 用户：日常不必按周或按月）。
 * 读不出来就返回 null 交给原来的每周分支——宁可少认一种说法，也不要猜个周期把一件事铺满整月。
 */
export function dayCycleFromWords(raw: string): { rrule: string; phrase: string } | null {
  for (const m of raw.matchAll(NL_DAYCYCLE)) {
    const phrase = m[0];
    if (m[1] != null) {                                   // 「三天里练两天休一天」这种整段说法
      const work = asNum(m[2]) ?? asNum(m[1]), rest = asNum(m[3]);
      if (work != null && rest != null && work >= 1 && rest >= 1 && work + rest <= 60) {
        return { rrule: dayCycleRrule(work, rest), phrase };
      }
      continue;
    }
    if (phrase.startsWith('隔')) {                        // 隔天＝做 1 休 1；隔两天＝做 1 休 2
      return { rrule: dayCycleRrule(1, asNum(m[4]) ?? 1), phrase };
    }
    const n = asNum(m[5]);                                // 每 N 天一次（N≥2 才算；「每天」走原来的全周分支）
    if (n != null && n >= 2) return { rrule: `FREQ=DAILY;INTERVAL=${n}`, phrase };
  }
  return null;
}

function nlTitle(raw: string): string {
  let t = raw.replace(NL_DAYCYCLE, ' ').replace(NL_WEEKDAYS, ' ');
  for (const [re] of WEEKDAY_WORDS) t = t.replace(re, '');
  t = t
    .replace(NL_PERIOD, '')
    .replace(NL_DUR, '')
    .replace(NL_TIME, '')
    .replace(/[，,、；;\s]+/g, ' ')
    .trim();
  return t.replace(/^(?:去|要|和|与|的)+/, '').trim() || raw;
}

export function parseRoutineNL(text: string, anchor: string): NlResult {
  const raw = text.trim();
  const dow = new Set(WEEKDAY_WORDS.filter(([re]) => re.test(raw)).map(([, d]) => d));
  for (const clause of raw.matchAll(NL_WEEKDAYS)) {
    for (const token of clause[0].match(/[一二三四五六日天七]/g) ?? []) {
      dow.add(token === '天' || token === '七' ? 7 : WEEKDAY_TOKENS.indexOf(token) + 1);
    }
  }
  const cyc = dayCycleFromWords(raw);
  const every = /每天|每日|天天|每周|每个|工作日|隔周|单周|双周|每两周|周末|双休/.test(raw);
  const at = /(\d{1,2})[:：](\d{2})|(\d{1,2})\s*(点|时)/.exec(raw);
  // 「每月 1 号」不是周几能表达的：宁可拒掉让用户去表单写 RRULE，也不要悄悄变成每周一次
  if (/每月|每个月|月月|每个?月/.test(raw) && !cyc) return { ok: false, why: '按月的说法这里写不了：在日常表单里填 RRULE（FREQ=MONTHLY）。' };
  if (!every && !cyc && dow.size === 0) return { ok: false, why: '没说周期：写「每周三」「隔天」「练两天休一天」这种。' };
  if (!at) return { ok: false, why: '没说几点开始。' };
  const start = clockOf(at, raw);
  if (start == null) return { ok: false, why: '时间读不出：写「19:30」或「晚 7 点半」。' };
  const durM = /(\d{1,3})\s*(分钟|min)/.exec(raw);
  const durH = /(\d{1,2}(?:\.\d)?)\s*(小时|h)/.exec(raw);
  const mins = durM ? Number(durM[1]) : durH ? Math.round(Number(durH[1]) * 60) : 60;
  const title = nlTitle(raw);
  const weekdays = cyc ? []
    : dow.size ? [...dow].sort((a, b) => a - b)
      : /每天|每日|天天/.test(raw) ? [1, 2, 3, 4, 5, 6, 7]
        : /工作日/.test(raw) ? [1, 2, 3, 4, 5]
          : /周末|双休/.test(raw) ? [6, 7]
            : [weekdayOf(anchor)];
  const parity = /双周|偶数周/.test(raw) ? 'even' : /单周|隔周|每两周/.test(raw) ? 'odd' : 'all';
  return {
    ok: true,
    draft: {
      id: nid(), title, category: CAT_WORDS.find(([re]) => re.test(raw))?.[1] ?? 'other', location: null,
      // 按天循环走 rrule（含本地扩展 ON=），weekdays 留空：两套规则同时说话时展开只看 rrule
      weekdays, week_parity: parity, rrule: cyc?.rrule ?? null,
      start_time: hm(start), end_time: hm(Math.min(1439, start + mins)),
      // 结束日不预置：一句话录入的人没说过这事哪天停（11-24 用户），先一直开着，要停在日常页点一下
      start_date: anchor, end_date: null,
      cancel_dates: [], move_dates: {}, overrides: {}, color: null, locked: 0,
      preset_id: null, source: 'manual', external_id: null, archived_at: null,
      created_at: nowIso(), updated_at: nowIso(),
    },
  };
}

/** 相对锚点的起止：'2026-09-01' 起 weeks 周 */
export function semesterEnd(anchor: string, weeks: number): IsoDate {
  return addDays(anchor, Math.max(1, weeks) * 7 - 1);
}

export function daysSince(a: IsoDate, b: IsoDate): number {
  return diffDays(a, b);
}

const hm = (min: number) => String(Math.floor(min / 60) % 24).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
const MER = ['凌晨', '早上', '上午', '中午', '下午', '傍晚', '晚上', '夜里'];

function clockOf(m: RegExpExecArray, raw: string): number | null {
  if (m[1]) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }
  let h = Number(m[3]);
  if (h > 23) return null;
  // 「晚 7 点半」也常见：MER 里没有的单词形补一层兜底，否则会被读成早上 7 点
  const mer = MER.find(w => raw.includes(w)) ?? (raw.includes('晚') || raw.includes('夜里') ? '晚上' : '');
  if ((mer === '下午' || mer === '晚上' || mer === '傍晚' || mer === '夜里') && h < 12) h += 12;
  if (mer === '中午' && h < 11) h += 12;
  const half = raw.includes('半') ? 30 : 0;
  return h * 60 + half;
}
