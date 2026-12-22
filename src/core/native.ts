/**
 * 原生壳（Android APK）里网页跑不通的三件事，都在这里补：
 * ① WebView 没有 `new Notification()`，提醒会静默失效；
 * ② blob / dataURL 挂 `<a download>` 点下去没反应，导出备份、CSV、.ics、分享卡片全废；
 * ③ 产物是随 APK 打进包里的，运行期缓存（sw.js）没有意义，反而会让升级后的旧页面留在屏上。
 *
 * 判定只认原生桥注入的 `window.Capacitor`，且一律在事件回调里懒调用——
 * 模块顶层求值时桥脚本可能还没跑完。插件全部动态 import：网页首包不掺 Capacitor 代码。
 */

import type { LocalNotificationsPlugin } from '@capacitor/local-notifications';

type Bridge = { isNativePlatform?: () => boolean; getPlatform?: () => string };
const bridge = () => typeof window === 'undefined' ? undefined : (window as unknown as { Capacitor?: Bridge }).Capacitor;

export const isNative = (): boolean =>
  typeof window !== 'undefined' &&
  bridge()?.isNativePlatform?.() === true;

export const isAndroid = (): boolean => isNative() && bridge()?.getPlatform?.() === 'android';

type PermissionState = 'granted' | 'denied' | 'prompt';

let notif: LocalNotificationsPlugin | null = null;
export const loadNotifications = async (): Promise<LocalNotificationsPlugin> =>
  (notif ??= (await import('@capacitor/local-notifications')).LocalNotifications);

const toState = (display: string): PermissionState =>
  display === 'granted' ? 'granted' : display === 'denied' ? 'denied' : 'prompt';

/** 同一条规则当天只喊一次，但原生通知要一个整数 id 才能被后发的顶掉——按 tag 稳定散列 */
const idOf = (tag: string): number => {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) | 0;
  return (h >>> 1) % 1_000_000;
};

export const nativeCheck = async (): Promise<PermissionState> => toState((await (await loadNotifications()).checkPermissions()).display);

export const nativeAsk = async (): Promise<PermissionState> => toState((await (await loadNotifications()).requestPermissions()).display);

export const nativeNotify = async (title: string, body: string, tag: string): Promise<void> => {
  await (await loadNotifications()).schedule({ notifications: [{ id: idOf(tag), title, body }] });
};

export function syncSystemBars() {
  if (!isAndroid()) return;
  const root = document.documentElement;
  const paint = () => {
    void import('./android').then(({ android }) => android.theme({ dark: root.dataset.theme === 'dark' })).catch(console.error);
  };
  const observer = new MutationObserver(paint);
  observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  window.addEventListener('focus', paint);
  paint();
  return () => { observer.disconnect(); window.removeEventListener('focus', paint); };
}

export const nativeSave = async (filename: string, data: string, encoding: 'utf8' | 'base64',
  mime: string, destination: 'downloads' | 'picker' | 'share'): Promise<import('./android').SaveResult> => {
  if (destination !== 'share') {
    const { android } = await import('./android');
    return android.save({ filename, data, binary: encoding === 'base64', mime: mime.split(';')[0], downloads: destination === 'downloads' });
  }
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  const { Share } = await import('@capacitor/share');
  const res = await Filesystem.writeFile({
    path: 'DayDiff/' + Date.now() + '-' + filename,
    data,
    directory: Directory.Cache,
    recursive: true,
    ...(encoding === 'utf8' ? { encoding: Encoding.UTF8 } : {}),
  });
  await Share.share({ title: filename, url: res.uri, dialogTitle: 'DayDiff 导出' });
  return {};
};
