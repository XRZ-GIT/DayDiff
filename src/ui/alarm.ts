/**
 * A1 的那半条：**页面开着的时候**，把当天到点的提醒挂成系统通知。
 * 不宣称 Web Push——静态托管没有 VAPID 服务端，写"接了推送"就是假话（feature-gap A1）。
 * 关掉页面之后由 A2 导出的 .ics 里的 VALARM 交给系统日历去响，那条路不依赖本进程活着。
 *
 * 11-25 自检修掉两个真 bug：
 * ① 原先读 `reminder` 表的 `r.at`——那张表只有 lead_min/rule_json/channel，**没有 at**，永远读不到；
 * ② 改成读 openReminders 之后又错一次：那道查询只返回"已经在提前量窗口内"的草稿，
 *    而我拿 `at > now` 去筛未来——**已经到点的才被返回，未来的根本不在这批里**，
 *    结果一条也不会发。正确做法是每分钟扫一次、按 rule_id 当天只发一次。
 */
import { dayKeyFor } from '../core/date';
import { openReminders, type ReminderItem } from '../db/notify';
import { isAndroid, isNative, nativeAsk, nativeCheck, nativeNotify } from '../core/native';
import { MUST_NOTIFY_SETTING } from '../core/mustNotify';
import { get, settingGet } from '../db/db';

/** 原生壳里拿权限是异步的，结果记在模块变量上，屏上读状态保持同步签名 */
let nativePerm: string | null = null;

export const notifySupported = (): boolean => isNative() || (typeof window !== 'undefined' && 'Notification' in window);
export const notifyState = (): string => isNative()
  ? (nativePerm ?? 'prompt')
  : (notifySupported() ? Notification.permission : 'unsupported');

export const fireKey = (date: string, ruleId: string): string => 'daydiff-alarm:' + date + ':' + ruleId;

/** 纯函数：这批草稿里哪些还没发过（可测，不碰浏览器存储） */
export function dueAlarms(items: Pick<ReminderItem, 'rule_id'>[], fired: ReadonlySet<string>): string[] {
  return items.map(i => i.rule_id).filter(id => !fired.has(id));
}

export function show(title: string, opt: { body?: string; tag?: string } = {}): void {
  if (isNative()) {
    if (nativePerm !== 'granted') return;
    void nativeNotify(title, opt.body ?? '', opt.tag ?? 'daydiff').catch(() => {});
    return;
  }
  if (!notifySupported() || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body: opt.body ?? '', tag: opt.tag ?? 'daydiff', icon: './icon-192.png' });
  } catch {
    // 某些浏览器只认 serviceWorkerRegistration.showNotification；拿不到就算了，不打扰用户
  }
}

/** 用户点「允许通知」时调这个：拿权限 + 立刻发一条能看见的凭据 */
export async function askNotify(): Promise<string> {
  if (isNative()) {
    nativePerm = await nativeAsk();
    if (nativePerm === 'granted') show('DayDiff 通知已开启', { body: '你可以在设置里指定要提醒的事项。' });
    return nativePerm;
  }
  if (!notifySupported()) return 'unsupported';
  const p = await Notification.requestPermission();
  if (p === 'granted') show('DayDiff 会在这里提醒你', { body: '上课前 10 分钟、睡前结账，都走系统通知。' });
  return p;
}

const readFired = (date: string, ids: string[]): Set<string> => {
  const out = new Set<string>();
  try {
    for (const id of ids) if (localStorage.getItem(fireKey(date, id))) out.add(id);
  } catch { /* 隐私模式下读不到就当没发过，最坏是多喊一次 */ }
  return out;
};

/** 每分钟扫一次：openReminders 已经算好"现在该说的"，这里只负责说一次 */
export async function primeAlarms(now = new Date()): Promise<number> {
  if (isNative() && nativePerm === null) nativePerm = await nativeCheck();
  if (notifyState() !== 'granted') return 0;
  const date = dayKeyFor(now, Number(await settingGet('day_cut_hour') ?? '4'));
  const hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  let items = await openReminders(date, hm);
  if (isAndroid() && (await settingGet(MUST_NOTIFY_SETTING)) === '1') {
    const keep = await Promise.all(items.map(async item => !item.plan_slot_id || item.kind !== 'plan_start' ||
      (await get('plan_slot', item.plan_slot_id))?.priority !== 'must'));
    items = items.filter((_, index) => keep[index]);
  }
  const fired = readFired(date, items.map(i => i.rule_id));
  let n = 0;
  for (const id of dueAlarms(items, fired)) {
    const it = items.find(x => x.rule_id === id);
    if (!it) continue;
    try { localStorage.setItem(fireKey(date, id), '1'); } catch { /* 存不下也要把这条喊出去 */ }
    show(it.text.slice(0, 42), { body: it.at ? it.at + ' 到点' : '现在可以说一句', tag: id });
    n += 1;
  }
  return n;
}
