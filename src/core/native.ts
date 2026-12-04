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

/** 写进应用目录再拉起系统分享面板：用户能存文件，也能直接选「添加到日历」把 .ics 交给日历应用 */
/**
 * 写进应用目录再拉起系统分享面板：用户能存文件，也能直接选「添加到日历」把 .ics 交给日历应用。
 * encoding 这里玩不起：插件的 Encoding 枚举没有 BASE64，而 README 写明「不传 encoding 就按 base64 落盘」，
 * 所以文本要显式给 UTF8，PNG 反而必须什么都不传。
 */
export const nativeSave = async (filename: string, data: string, encoding: 'utf8' | 'base64'): Promise<void> => {
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  const { Share } = await import('@capacitor/share');
  const res = await Filesystem.writeFile({
    path: 'DayDiff/' + filename,
    data,
    directory: Directory.Documents,
    recursive: true,
    ...(encoding === 'utf8' ? { encoding: Encoding.UTF8 } : {}),
  });
  await Share.share({ title: filename, url: res.uri, dialogTitle: 'DayDiff 导出' });
};
