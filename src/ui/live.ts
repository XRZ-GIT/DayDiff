/**
 * 刷新总线：IndexedDB 写完没人通知页面，所以由写入方喊一声（本地优先，无服务端推送）。
 * 取数一律走 useLive——漏喊一次就是一次「按了没反应」，比慢更糟。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

let ver = 0;
const subs = new Set<() => void>();

export function invalidate(): void {
  ver += 1;
  for (const fn of [...subs]) fn();
}

export function useLiveVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => { subs.delete(cb); };
    },
    () => ver,
    () => ver,
  );
}

export interface Live<T> { data: T; ready: boolean; error: Error | null }

/** deps 变了重取；任何一次 invalidate 也重取。取数失败要把原因亮出来，不能让人对着一副永远转不完的骨架 */
export function useLive<T>(load: () => Promise<T>, deps: readonly unknown[], fallback: T): Live<T> {
  const version = useLiveVersion();
  // 同一查询等待 IndexedDB 时保持引用稳定。否则 [] / new Map() 作为下游
  // 查询依赖会在每次渲染时触发新查询，连续的微任务可能阻塞数据库回调和触摸事件。
  const loading = useMemo<Live<T>>(() => ({ data: fallback, ready: false, error: null }), deps);
  const [state, setState] = useState<(Live<T> & { deps: readonly unknown[] }) | null>(null);
  useEffect(() => {
    let on = true;
    Promise.resolve().then(load)
      .then((d) => { if (on) setState({ data: d, ready: true, error: null, deps }); })
      .catch((e: unknown) => {
        if (!on) return;
        const err = e instanceof Error ? e : new Error(String(e));
        console.error('[DayDiff] 取数失败', err);
        // 不静默：把失败挂到 DOM 上，页面能看见，测试也能量到（B7 要求"取数失败"不许只进控制台）
        setState({ data: fallback, ready: true, error: err, deps });
      });
    return () => { on = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, version]);
  return state && deps.length === state.deps.length && deps.every((d, i) => Object.is(d, state.deps[i]))
    ? state
    : loading;
}

/** 写完就刷：动作函数一律走这里，别在按钮里手写 invalidate */
export async function runAction<T>(fn: () => Promise<T>): Promise<T> {
  const out = await fn();
  invalidate();
  return out;
}

export function useMinuteClock(): Date {
  const minute = () => Math.floor(Date.now() / 60_000);
  const [tick, setTick] = useState(minute);
  useEffect(() => {
    const refresh = () => setTick(minute());
    const timer = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return new Date(tick * 60_000);
}

/**
 * 账本翻页是自己会发生的：页面开着跨过日切点时喊一声，顶栏日期、今日页、对账默认日才不会停在旧那本。
 * `read` 由调用方给（避开 ui→db 的环），30 秒一次足够——它要纠正的是一句「明天」，不是分钟。
 */
export function useDayBook(read: () => string): string {
  // 启动时会异步读出用户的日切设置。在首屏就绪的那次渲染立即采用新值，
  // 避免等到第一次轮询或回到前台才换日、卸载已经打开的录入表单。
  useLiveVersion();
  const book = read();
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'hidden' && read() !== book) invalidate();
    };
    const t = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [read, book]);
  return book;
}

/** 回到前台时重新读取系统状态。调用者在卸载时解除两处监听。 */
export function onForeground(refresh: () => void) {
  const onVisible = () => { if (!document.hidden) refresh(); };
  window.addEventListener('focus', onVisible);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    window.removeEventListener('focus', onVisible);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
