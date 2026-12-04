/**
 * 外壳（design §5 AppShell）：hash 路由 + 底部五 tab + 全局快捷键。
 * 报告页与设置页走 React.lazy——它们不在首屏路径上（design §7 的首包预算）。
 * 首跑不再拦一个「先选你是谁」的弹层（11-24 用户：不应该定义人群）：起来就是空账本＋首屏三步示例。
 * 收集箱（#/inbox）已删：录入与补齐合进「排一件事」，旧链接落回今日页。
 */
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { CalendarDays, CheckSquare, LayoutGrid, Settings as SettingsIcon, Sun, X } from 'lucide-react';
import { TodayPage } from './pages/Today';
import { RoutinesPage } from './pages/Routines';
import { ReconcilePage } from './pages/Reconcile';
import { ensureSettings } from './db/db';
import { primeCutHour, todayLedger } from './db/day';
import { rolloverYesterday } from './db/diff';
import { primeAlarms } from './ui/alarm';
import { isAndroid } from './core/native';
import { seedDemo } from './db/demo';
import { ensureDetectors } from './db/insight';
import { ensureReminders } from './db/notify';
import { installKb } from './kb/loader';
import { settlementToast, ToastHost, toast } from './ui/toast';
import { LoadError, Skeleton } from './ui/bits';
import { invalidate, useDayBook, useLive, useLiveVersion } from './ui/live';
import { useHash } from './ui/route';

const ReportPage = lazy(() => import('./pages/Report').then(m => ({ default: m.ReportPage })));
const SettingsPage = lazy(() => import('./pages/Settings').then(m => ({ default: m.SettingsPage })));

const TABS = [
  { hash: '#/today', label: '今日', icon: Sun },
  { hash: '#/routine', label: '日常', icon: LayoutGrid },
  { hash: '#/reconcile', label: '对账', icon: CheckSquare },
  { hash: '#/report', label: '报告', icon: CalendarDays },
] as const;

const fire = (name: string, detail?: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }));

/** 顶栏写的是「今天这本账」的日期：凌晨日切之前还属于昨天，和今日页、对账页默认看的必须是同一天 */
const ledgerLabel = (book: string): string =>
  new Date(book + 'T12:00').toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short' });

/**
 * design §8 的唯一全局 handler：打字、IME 组字、带修饰键都不接管——
 * 补记框（N 键打开）里打拼音按 t 不许把计时起起来，所以焦点在输入类元素上时一律放行。
 */
function useShortcuts() {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (!t || e.isComposing) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return;
      const k = e.key.toLowerCase();
      if (k === 't') { e.preventDefault(); fire('dd:timer'); }
      else if (k === 'n') { e.preventDefault(); fire('dd:new'); }
      else if (k === 'y') { e.preventDefault(); window.location.hash = '#/reconcile'; }
      else if (e.key === 'ArrowLeft') fire('dd:day', -1);
      else if (e.key === 'ArrowRight') fire('dd:day', 1);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
}

export function App() {
  const hash = useHash();
  const lastPage = useRef('#/today');
  // 界面上没有「载入演示数据」了：只有地址带 ?demo=1 时铺一次，铺完把参数擦掉（用户 11-25）
  useEffect(() => {
    const h = window.location.hash;
    if (!/[?&]demo=1/.test(h)) return;
    // 只给空库铺 demo：`seedDemo(true)` 会先 clearAll，用户录了自己的数据后刷新一次演示链接就没了
    void seedDemo(false)
      .then(st => {
        window.location.hash = h.replace(/[?&]demo=1/, '');
        invalidate();
        if (st !== 'skip') toast('已铺一份演示数据（300 天）');
      })
      // 静默失败是最坏结果：页面上看着像"演示版本来就是空的"（11-26 线上 ?demo=1 就查不出原因）
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        console.error('[DayDiff] 演示数据没铺上', e);
        toast('演示数据没铺上：' + msg);
        if (typeof document !== 'undefined') document.documentElement.dataset.demoError = msg.slice(0, 120);
      });
  }, []);
  useEffect(() => { const t = window.setInterval(() => { void primeAlarms(); }, 60_000); return () => window.clearInterval(t); }, []);
  const [offline, setOffline] = useState(!navigator.onLine);
  const book = useDayBook(todayLedger);
  useShortcuts();

  // 首屏不再问「你是谁」（11-24 用户：不应该定义人群）：起来就是一张空账本，只有「读库没读到位」这一个骨架态。
  // load 里不许喊 invalidate——那会把自己的重跑变成无穷遍，页面永远停在骨架。
  const { ready: booted, error: bootError } = useLive(async () => {
    await ensureSettings();
    await ensureReminders();
    await ensureDetectors();
    await primeCutHour();
    return true;
  }, [], false);
  useEffect(() => {
    if (!booted || bootError) return;
    void rolloverYesterday(book)
      .then(rollover => { if (rollover) settlementToast('昨天的未完成事项已续排', rollover); })
      .catch(console.error);
  }, [book, booted, bootError]);
  const revision = useLiveVersion();
  useEffect(() => {
    if (!booted || bootError || !isAndroid()) return;
    void import('./ui/mustNotify').then(module => module.syncMustNotifications()).catch(console.error);
  }, [booted, bootError, revision]);
  useEffect(() => {
    if (!booted || bootError || !isAndroid()) return;
    let active = true;
    let remove: (() => Promise<void>) | undefined;
    const sync = () => {
      if (document.visibilityState === 'hidden') return;
      void import('./ui/mustNotify').then(module => module.syncMustNotifications()).catch(console.error);
    };
    void import('./ui/mustNotify').then(async module => {
      if (!active) return;
      const listener = await module.listenMustNotifications();
      if (active) remove = () => listener.remove();
      else await listener.remove();
    }).catch(console.error);
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      active = false;
      if (remove) void remove().catch(console.error);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [booted, bootError]);

  // 知识库是次包：不拦首屏，装完再喊一次刷新（类目名与词表可见范围都读它）
  useEffect(() => {
    installKb().then(n => { if (n) invalidate(); }).catch(() => toast('词典没装上：联网后刷新一次就好'));
  }, []);

  useEffect(() => {
    const on = () => setOffline(!navigator.onLine);
    window.addEventListener('online', on);
    window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);

  // '#/inbox' 是删掉的那一页（提醒与旧书签还指着它）：落回今日页，别留白屏
  const page = hash.split('?')[0] === '#/inbox' ? '#/today' : hash.split('?')[0];
  const Current = page === '#/report' ? ReportPage : page === '#/settings' ? SettingsPage :
    page === '#/routine' ? RoutinesPage : page === '#/reconcile' ? ReconcilePage : TodayPage;
  useEffect(() => {
    if (TABS.some(tab => tab.hash === page)) lastPage.current = page === '#/today' && hash.startsWith('#/inbox') ? page : hash;
  }, [hash, page]);
  useEffect(() => { window.scrollTo(0, 0); }, [page]);

  return (
    <div className="shell">
      <header className="topbar">
        <svg className="topbar__mark" viewBox="0 0 24 24" role="img" aria-label="DayDiff：计划与实际对得上">
          <rect x="2.6" y="2.6" width="18.8" height="18.8" rx="6" className="mark-box" />
          <path d="M12 5.2v13.6" className="mark-div" />
          <path d="M6.2 12h4.2M8.3 9.9v4.2" className="mark-plan" />
          <path d="M14.4 12.7l1.9 1.9 3.1-4" className="mark-actual" />
        </svg>
        <span className="topbar__brand">DayDiff</span>
        <span className="topbar__date num">{ledgerLabel(book)}</span>
        <span className="grow" />
        {offline && <span className="offline-flag">离线中，本地已存</span>}
        {page === '#/settings'
          ? <a className="iconbtn topbar__action" href={lastPage.current} aria-label="关闭设置"><X size={17} aria-hidden="true" /></a>
          : <a className="iconbtn topbar__action" href="#/settings" aria-label="设置"><SettingsIcon size={17} aria-hidden="true" /></a>}
      </header>

      <main className="main">
        {bootError ? (
          <div className="page"><LoadError retry={invalidate} /></div>
        ) : !booted ? (
          <Skeleton rows={6} />
        ) : (
          <Suspense fallback={<Skeleton rows={6} />}>
            <Current />
          </Suspense>
        )}
      </main>

      <nav className="tabbar" aria-label="主导航">
        {TABS.map(t => (
          <a key={t.hash} href={t.hash} aria-current={page === t.hash ? 'page' : undefined}>
            <span className="tabbar__icon"><t.icon size={17} aria-hidden="true" /></span>
            {t.label}
          </a>
        ))}
      </nav>

      <ToastHost />
    </div>
  );
}
