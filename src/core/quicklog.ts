/**
 * 一句话里的时间解析（PRD §4.3 路径 2、design §2「事后补记」＋「排一件事」）。
 * 只做规则，不调模型：解析不出时间也要把原文留住，UI 必须能手动改时段——
 * 「只显示无法识别」是这条流程最容易被糊过去的地方。
 * 同理不许兜默认值：只读到一个钟点就只给开始时间，宁可回头追问时长。
 *
 * 11-24 加的两件事（用户：「明天要开会／下午要开会／下午两点开会，应该根据输入自动匹配」）：
 * · 日期说法（今天/明天/后天/周X/昨晚）解析成 day_offset，排期落到那一天，而不是硬塞在当前页；
 * · 只有模糊时段（下午、晚上）时给一个 window，**不再编一个假时长**——会议开多久本来就得事后才记得。
 */
import { addDays, addMonths, clamp, diffDays, isoFromParts, isValidDate, monthStart, todayISO, normalizeMinute, toHM, weekdayOf } from './date';

export type QuickMode = 'range' | 'duration' | 'window' | 'none';

/** 模糊时段：只写了「下午」时的可能区间，窗口从 13:00 起算（下午两点开会不该被当成 12:00） */
export interface QuickWindow { label: string; from: number; to: number }

export interface QuickParse {
  mode: QuickMode;
  /** 一天的分钟数（0-1440，跨日可以超过 1440）；解析不到就是 null */
  start_min: number | null;
  end_min: number | null;
  minutes: number | null;
  /** 去掉时间片段后剩下的事名 */
  text: string;
  /** 「刚才 40 分钟」这种相对说法贴到当下；只给时长不给落点时不猜 */
  anchored: boolean;
  /** 缺什么，一句人话 */
  why: string | null;
  /** 原文里读到的时间写法，预览行要把它高亮回去 */
  raw_time: string | null;
  /** 相对当前页的天数：明天=1、昨天=-1、周五=下一个周五；没写就是 null（留在本页） */
  day_offset: number | null;
  /** 读到日期说法的原文，用来把「明天」画回预览行 */
  day_raw: string | null;
  /** 只说了时段没说钟点时的窗口；读到确切钟点为 null */
  window: QuickWindow | null;
  /** 截止说法读出的天数偏移：「这两天」=1、「周五前」=到那个周五；没说就是 null */
  due_offset: number | null;
  /** 截止说法的原文，预览行要把它还给用户看 */
  due_raw: string | null;
}

const CN: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };
const MERIDIEM = '凌晨|早上|上午|中午|下午|傍晚|晚上|夜里';

const num = (t: string): number | null => (/^\d+$/.test(t) ? Number(t) : CN[t] ?? null);
const tailMin = (t: string): number => (t === '半' ? 30 : t === '一刻' ? 15 : t === '两刻' || t === '二刻' ? 30 : t === '三刻' ? 45 : 0);

/** 一个钟点片段：可选前缀 + 数字 + 可选「点/时」+ 可选「半/刻」；读不出合法小时给 null */
const CLOCK = `(?:(${MERIDIEM})\\s*)?(\\d{1,2}[:：]\\d{1,2}|十一|十二|[零一二两三四五六七八九十]|\\d{1,2})\\s*(点|时)?\\s*(半|一刻|两刻|三刻|二刻)?`;

/** 时间标记：钟点必须有「点/时/冒号/前缀」之一，否则「第3章」「3-4遍」也会被当成时段 */
const MARKED = /[:：]|点|时|上午|下午|中午|晚上|早上|夜里|凌晨|傍晚|半夜/;

const readPart = (meridiem: string | undefined, value: string, tail: string): number | null => {
  let hour: number, minute: number;
  if (/^\d{1,2}[:：]\d{1,2}$/.test(value)) {
    const [h, mi] = value.split(/[:：]/).map(Number);
    hour = h; minute = mi;
  } else {
    const h = num(value);
    if (h == null) return null;
    hour = h; minute = 0;
  }
  if (hour > 24 || minute > 59) return null;
  if (meridiem === '中午' && hour < 12) hour = 12;
  if ((meridiem === '下午' || meridiem === '晚上' || meridiem === '傍晚') && hour < 12) hour += 12;
  if (meridiem === '凌晨' && hour === 12) hour = 0;
  return clamp(hour * 60 + minute + tailMin(tail), 0, 1440);
};

const part = (m: RegExpMatchArray, off: number, fallback?: string): number | null =>
  readPart(m[off] ?? fallback, m[off + 1] ?? '', m[off + 3] ?? '');

const RANGE_RE = new RegExp(CLOCK + '\\s*(?:到|至|-|~|—|－)\\s*' + CLOCK, 'g');
const SOLO_RE = new RegExp(CLOCK, 'g');
const DUR_RE = new RegExp('(刚才|刚刚)?\\s*(?:(\\d{1,2}|[一二两三四五六])\\s*(?:小时|h)(?:\\s*(\\d{1,2})\\s*分钟?)?|(\\d{1,3})\\s*(?:分钟|min|m)(?![a-zA-Z]))', 'i');

/** 句子里单独写着的钟点（带前缀或冒号才算，光一个数字不当时间） */
function firstClock(text: string, fallback?: string): { min: number; raw: string } | null {
  for (const m of text.matchAll(SOLO_RE)) {
    if (!MARKED.test(m[0])) continue;
    const a = part(m, 1, fallback);
    if (a != null) return { min: a, raw: m[0] };
  }
  return null;
}

const cleanText = (input: string, drop: string | null): string =>
  (drop ? input.replace(drop, ' ') : input).replace(/\s+/g, ' ').replace(/^[，,、；;\s]+|[，,、；;\s]+$/g, '').trim();

/* ───────── 日期与时段说法 ───────── */

/** 长写法排在前面：「今天晚上」不能被切成「今天」＋「晚上」 */
const DAY_WORDS: [string, number, string | null][] = [
  ['今天晚上', 0, '晚上'], ['昨天晚上', -1, '晚上'], ['明天晚上', 1, '晚上'], ['今天下午', 0, '下午'], ['今天上午', 0, '上午'],
  ['今天', 0, null], ['今日', 0, null], ['今晚', 0, '晚上'], ['今早', 0, '早上'], ['明晚', 1, '晚上'], ['明早', 1, '早上'],
  ['昨天', -1, null], ['昨日', -1, null], ['昨晚', -1, '晚上'],
  ['明天', 1, null], ['明日', 1, null], ['后天', 2, null], ['前天', -2, null], ['大后天', 3, null],
];
const WD_IDX: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const DAY_RE = /(大后天|今天晚上|昨天晚上|明天晚上|今天下午|今天上午|下周[一二三四五六日天]|周[一二三四五六日天]|星期[一二三四五六日天]|今晚|今早|明晚|明早|昨晚|今天|今日|昨天|昨日|明天|明日|后天|前天)/;
const WINDOW_RANGE: Record<string, [number, number]> = {
  凌晨: [0, 6], 早上: [7, 12], 上午: [8, 12], 中午: [11, 14], 下午: [13, 18], 傍晚: [17, 19], 晚上: [18, 23], 夜里: [22, 24],
};

/** 模糊时段的锚点（`axis.placeInWindow` 的起点）：这个词读不到就返回 null，不替用户猜一个时间 */
export function windowFrom(label: string | null | undefined): number | null {
  const r = label ? WINDOW_RANGE[label] : null;
  return r ? r[0] * 60 : null;
}

/** 「周X」按参照日往后找最近的一天，正好是今天就算今天；「下周X」则是下个自然周的那天 */
function offsetOfWeekday(word: string, ref: string, plusWeek: boolean): number | null {
  const key = word.replace(/^(下周|下|星期|周|本)/, '');
  const target = WD_IDX[key];
  if (target == null) return null;
  const now = weekdayOf(ref);
  return plusWeek ? (7 - now) + target : (target - now + 7) % 7;
}

/* ───────── 截止说法 ───────── */

/** 这些词说的是「哪天之前要办完」，不是「排在哪一天」：只写截止，不抢落点 */
const DUE_FIXED: Record<string, number> = { 今明两天: 1, 这两天: 1, 这俩天: 1, 今天前: 0, 明天前: 1, 后天前: 2 };
const DEADLINE_NUMBER = String.raw`\d{1,4}|[一二两三四五六七八九十]{1,3}`;
const DUE_RE = new RegExp([
  String.raw`\d{4}-\d{1,2}-\d{1,2}前`,
  '(?:\\d{4}年)?(?:' + DEADLINE_NUMBER + ')月(?:' + DEADLINE_NUMBER + ')[号日]前',
  '(?:' + DEADLINE_NUMBER + ')天内',
  Object.keys(DUE_FIXED).join('|'),
  '本周内|这周内|下周内|周内|(?:下个?周|星期|周)[一二三四五六日天]前',
  '(?:' + DEADLINE_NUMBER + ')[号日]前',
].join('|'));

function deadlineNumber(text: string): number | null {
  const direct = num(text);
  if (direct != null) return direct;
  const match = /^([二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text);
  if (!match) return null;
  return (match[1] ? CN[match[1]] : 1) * 10 + (match[2] ? CN[match[2]] : 0);
}

function absoluteDeadline(year: number | null, month: number, day: number, ref: string): number | null {
  if (!isValidDate(isoFromParts(year ?? 2000, month, day))) return null;
  if (year != null) return diffDays(ref, isoFromParts(year, month, day));
  const refYear = Number(ref.slice(0, 4));
  for (let y = refYear; y <= refYear + 8; y++) {
    const date = isoFromParts(y, month, day);
    if (date >= ref && isValidDate(date)) return diffDays(ref, date);
  }
  return null;
}

/** 「3号前」：本月那个号还没过就本月，过了就下月；月底装不下的收到最后一天 */
function offsetOfMonthDay(n: number, ref: string): number | null {
  if (n < 1 || n > 31) return null;
  const [y, m] = ref.split('-').map(Number);
  let target = isoFromParts(y, m, Math.min(n, new Date(y, m, 0).getDate()));
  if (target < ref) {
    const nx = monthStart(addMonths(ref, 1));
    const [ny, nm] = nx.split('-').map(Number);
    target = isoFromParts(ny, nm, Math.min(n, new Date(ny, nm, 0).getDate()));
  }
  return diffDays(ref, target);
}

function readDue(src: string, ref: string): { offset: number; raw: string } | null {
  const m = DUE_RE.exec(src);
  if (!m) return null;
  const w = m[0];
  if (DUE_FIXED[w] != null) return { offset: DUE_FIXED[w], raw: w };
  if (w.endsWith('天内')) {
    const days = deadlineNumber(w.slice(0, -2));
    return days != null && days > 0 ? { offset: days - 1, raw: w } : null;
  }
  if (w.endsWith('周内')) {
    const toSunday = 7 - weekdayOf(ref);
    return { offset: w.startsWith('下') ? toSunday + 7 : toSunday, raw: w };
  }
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})前$/.exec(w);
  const full = /^(?:(\d{4})年)?([^月]+)月([^号日]+)[号日]前$/.exec(w);
  if (iso || full) {
    const [, y, m, d] = (iso ?? full)!;
    const month = deadlineNumber(m), day = deadlineNumber(d);
    const offset = month != null && day != null ? absoluteDeadline(y ? Number(y) : null, month, day, ref) : null;
    return offset == null ? null : { offset, raw: w };
  }
  if (/[号日]前$/.test(w)) {
    const day = deadlineNumber(w.slice(0, -2));
    const offset = day == null ? null : offsetOfMonthDay(day, ref);
    return offset == null ? null : { offset, raw: w };
  }
  const o = offsetOfWeekday(w.replace(/前$/, ''), ref, /^下/.test(w));
  return o == null ? null : { offset: o, raw: w };
}

function readDayWord(src: string, ref: string): { offset: number | null; raw: string | null; window: string | null } {
  const m = DAY_RE.exec(src);
  if (!m) return { offset: null, raw: null, window: null };
  const w = m[0];
  if (/^(下|星期|周)/.test(w)) {
    const o = offsetOfWeekday(w, ref, w.startsWith('下'));
    return { offset: o, raw: w, window: null };
  }
  const hit = DAY_WORDS.find(([word]) => word === w);
  return { offset: hit ? hit[1] : null, raw: w, window: hit ? hit[2] : null };
}

function readWindowWord(src: string): QuickWindow | null {
  for (const [label, [from, to]] of Object.entries(WINDOW_RANGE)) {
    if (src.includes(label)) return { label, from: from * 60, to: to * 60 };
  }
  return null;
}

export function parseQuick(input: string, nowMinutes?: number, ref: string = todayISO(), deadlineRef = ref): QuickParse {
  const src = (input ?? '').trim();
  // 截止词先摘出来：留着它，「周五前交报表」的事名就成了「周五前交报表」
  const due = readDue(src, deadlineRef);
  const body = due ? src.replace(due.raw, ' ') : src;
  const day = readDayWord(body, ref);
  const rest = cleanText(body, day.raw);
  const inherited = day.window ?? undefined;
  // 「今晚」的时段藏在日期词里，「明天下午」的时段单独写：两种都要算，日期词优先
  const win: QuickWindow | null = day.window
    ? { label: day.window, from: WINDOW_RANGE[day.window][0] * 60, to: WINDOW_RANGE[day.window][1] * 60 }
    : readWindowWord(rest);
  /** 日期说法要一并从原文里抹掉，否则「明天下午开会」的事名会变成「下午开会」 */
  /** 日期 + 时段叠在一起时（「明天下午两点」有钟点，「明天下午」没有）只有时段才算窗口 */
  const base = (mode: QuickMode, over: Partial<QuickParse>): QuickParse => ({
    mode, start_min: null, end_min: null, minutes: null, text: '', anchored: false, why: null, raw_time: null,
    day_offset: day.offset, day_raw: day.raw, window: null,
    due_offset: due?.offset ?? null, due_raw: due?.raw ?? null,
    ...over,
  });

  for (const m of rest.matchAll(RANGE_RE)) {
    const raw = m[0];
    if (!MARKED.test(raw)) continue;                     // 「3-4章」这种不是时段
    const a = part(m, 1, inherited);
    // 前缀只写一次（「下午2-4点」）：后半没写前缀时继承前半，否则「下午2-4点」会读成 2:00-4:00
    const b = readPart(m[5] ?? m[1] ?? inherited, m[6] ?? '', m[8] ?? '');
    if (a == null || b == null) continue;
    // 结束只写了「12点」这种小数字时，先想同一天/次日的合理解释：取第一个晚于开始的候选
    // （「下午11点到12点」=23:00–24:00，「22:00-01:00」跨日，PRD §4.4 边界）
    const end = [b, b + 720, b + 1440].find(v => v > a) ?? b + 1440;
    return base('range', { start_min: a, end_min: end, minutes: end - a, text: cleanText(rest, raw), raw_time: raw.trim() });
  }

  const dur = rest.match(DUR_RE);
  if (dur && (dur[2] != null || dur[4] != null)) {
    const hours = dur[2] != null ? num(dur[2]) ?? 0 : 0;
    const extra = dur[3] != null ? Number(dur[3]) : 0;
    const plain = dur[4] != null ? Number(dur[4]) : 0;
    const minutes = clamp(hours * 60 + extra + plain, 1, 1440);
    // 「晚上7点 复习概率论 60分钟」：钟点与时长分开写，落点照样读得出来，别退化成只有时长
    const at = firstClock(rest.replace(dur[0], ' '), inherited);
    if (at) {
      return base('duration', {
        minutes, start_min: at.min, end_min: at.min + minutes,
        text: cleanText(cleanText(rest, dur[0]), at.raw), raw_time: (at.raw.trim() + ' + ' + dur[0].trim()),
      });
    }
    const anchored = !!dur[1];
    const end = anchored && nowMinutes != null ? Math.floor(nowMinutes / 5) * 5 : null;
    return base('duration', {
      minutes, start_min: end == null ? null : normalizeMinute(end - minutes), end_min: end, anchored, window: win,
      text: cleanText(cleanText(rest, dur[0]), win?.label ?? null), raw_time: dur[0].trim(),
      why: end == null ? '读到 ' + minutes + ' 分钟，但没说是什么时候——补个时段。' : null,
    });
  }

  // 只给一个钟点：当作开始时间，缺的时长交给 UI 追问，不许兜 30/60 分钟
  const solo = firstClock(rest, inherited);
  if (solo) {
    return base('range', {
      start_min: solo.min, end_min: null, text: cleanText(rest, solo.raw), raw_time: solo.raw.trim(),
      why: '只读到开始时间，还缺结束或时长——开会这种事，散了再记也来得及。',
    });
  }

  // 没有钟点、只有「下午／晚上」这种模糊时段，或只说了哪天：给窗口，不编时长
  // （用户 11-24：会议这种事事先不知道要开多久，事后才记得——计划不必背着时长）
  // 没有钟点、只有「下午／晚上」这种模糊时段，或只说了哪天：给窗口，不编时长
  // （用户 11-24：会议这种事事先不知道要开多久，事后才记得——计划不必背着时长）
  const residual = win ? cleanText(rest, win.label) : rest;
  const broken = /\d{1,2}\s*(点|时)|\d{1,2}[:：]\d{1,2}/.test(residual);
  if ((day.offset != null || win != null || due != null) && !broken) {
    const w = win ?? { label: day.raw ?? due?.raw ?? '这天', from: 0, to: 1440 };
    return base('window', {
      window: w, text: cleanText(rest, win ? win.label : null),
      raw_time: [day.raw, due?.raw, win?.label].filter(Boolean).join(' '),
      why: win
        ? '只说到' + w.label + '，没定具体点——到时候记一下就准。'
        : due
          ? '读到「' + due.raw + '」是限期，不是要排的那天：排进这几天哪个空档都行。'
          : '说清了是哪天，还没说几点——不写钟点也行，排在那天就行。',
    });
  }

  return base('none', { text: src, why: '没读到时间：写个时段（14:00-15:00）、时长（40 分钟），或「明天/下午/周五前」都行；都没有也能确认后手动填。' });
}

const clock = (v: number) => toHM(v);

/** 「明天」「下午」这类说法在预览行里要能被看见，否则用户不知道系统听懂了哪几个字 */
function dayPrefix(p: QuickParse): string {
  const word = p.day_raw ?? p.due_raw;
  return !word || !p.day_offset && !p.due_offset ? '' : word + '　';
}

/** 预览行：把读到的时段换算成人话，读不到就直说缺什么 */
export function quickPreviewLabel(p: QuickParse): string {
  const head = dayPrefix(p);
  if (p.mode === 'none') return (head ? head + '　' : '') + (p.why ?? '没读到时间');
  if (p.mode === 'window') {
    const w = p.window!;
    return head + (w.from === 0 && w.to === 1440 ? w.label : w.label + '　' + clock(w.from) + '–' + clock(w.to)) + '　没定具体时长';
  }
  if (p.mode === 'duration') {
    const dur = (p.minutes ?? 0) + ' 分钟';
    const span = p.start_min != null && p.end_min != null ? '　' + clock(p.start_min) + '–' + clock(p.end_min) : '';
    return head + dur + span;
  }
  if (p.end_min == null) return head + clock(p.start_min!) + ' 起（还缺时长）';
  return head + clock(p.start_min!) + '–' + clock(p.end_min);
}

/** 排一件事的落点（design §2「排一件事」）：一句话读到什么就用什么，读不到的字段一律留空 */
export interface PlanTarget {
  title: string; date: string;
  start_time: string | null; end_time: string | null;
  /** 只说了「40 分钟」没说几点：格子进清单轨，时长带着走 */
  minutes: number | null;
  /** 模糊说法的原话（「明天」「下午」），用来告诉用户系统听懂了哪几个字 */
  due_hint: string | null;
  /** 「这两天／周五前」读出来的截止日：待处理那列按它排（null = 这句话没说限期） */
  due_date: string | null;
  /** 只给了截止日，未指定哪天或哪个时段要执行。 */
  deadline_only?: boolean;
}

/**
 * 「明天下午两点到三点开班会」→ 排到明天 14:00–15:00；「下午两点开会」→ 只钉 14:00 这个点。
 * 只有钟点时不编结束时间（PRD §4.7 anchor 档）；只有时长时也不编钟点。
 */
/**
 * 一次粘一周：按行拆，空行丢掉，每行各走一遍 parseQuick。
 * 某一行读不出时间也算有效（照样能记），但空行不算——那是用户按了回车，不是一条安排。
 */
export function parseLines(text: string): string[] {
  return (text ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

export function planTarget(raw: string, ref: string, deadlineRef = ref, cut = 0, now?: number): PlanTarget | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  if (now != null) {
    const relative = relativePlan(text, deadlineRef, now, cut);
    if (relative) return { title: relative.title, date: relative.date, start_time: toHM(relative.start),
      end_time: relative.minutes ? toHM(relative.start + relative.minutes) : null,
      minutes: relative.minutes, due_hint: null, due_date: relative.due };
  }
  const p = parseQuick(text, undefined, deadlineRef, deadlineRef);
  if (p.mode === 'none') return null;
  // window 是「下午开会」这种没钟点的说法：一个点都别落，只把时段名字带过去当提示
  const start = p.mode === 'window' ? null : p.start_min;
  const end = p.mode === 'window' ? null : p.end_min;
  const span = start != null && end != null && end > start ? end - start : null;
  return {
    title: p.text || text,
    date: p.day_offset != null ? addDays(deadlineRef, p.day_offset - (start != null && start < cut * 60 ? 1 : 0)) : ref,
    start_time: start != null ? toHM(start) : null,
    // 跨过午夜写成 00:00：轴和 hmSpan 都按「次日零点」算，这一段本来就画得出来
    end_time: span != null ? toHM(end!) : null,
    minutes: span == null && start == null && end == null ? p.minutes : null,
    due_hint: p.window?.label ?? p.day_raw ?? p.due_raw,
    due_date: p.due_offset != null ? addDays(deadlineRef, p.due_offset) : null,
    ...(p.due_offset != null && !p.day_raw && start == null && (!p.window || p.window.label === p.due_raw)
      ? { deadline_only: true } : {}),
  };
}

/** “半小时后跑步30分钟”的等待时间和用时分开解析。 */
export function relativePlan(text: string, wall: string, now: number, cut: number) {
  const match = text.match(/(半小时|\d+分钟|\d+小时)后/);
  if (!match) return null;
  const delta = match[1] === '半小时' ? 30 : parseInt(match[1]) * (match[1].endsWith('小时') ? 60 : 1);
  if (!Number.isSafeInteger(delta) || delta > 3650 * 1440) return null;
  const rest = cleanText(text, match[0]);
  const parsed = parseQuick(rest.replace(/半小时/g, '30分钟'), undefined, wall);
  const clock = now + delta;
  return { title: parsed.text || rest, start: clock % 1440, minutes: parsed.minutes,
    date: addDays(wall, Math.floor((clock - cut * 60) / 1440)), window: null,
    due: parsed.due_offset != null ? addDays(wall, parsed.due_offset) : null, deadline: false };
}
