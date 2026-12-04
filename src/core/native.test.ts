import { afterEach, describe, expect, it } from 'vitest';
import { isNative } from './native';

/**
 * APP 化的总闸，钉的是「网页版一点没变」：判定只认原生桥注入的 `window.Capacitor`，
 * 没有桥就是 false，通知、导出、SW 三处原生分支在浏览器里永远不会跑到。
 */
describe('isNative（原生壳判定）', () => {
  afterEach(() => { delete (globalThis as Record<string, unknown>).window; });

  it('节点环境没有 window，判 false', () => {
    expect(isNative()).toBe(false);
  });

  it('浏览器但没有原生桥 → false，继续走 Notification 与 <a download>', () => {
    (globalThis as Record<string, unknown>).window = {};
    expect(isNative()).toBe(false);
  });

  it('原生桥注入后才判 true', () => {
    (globalThis as Record<string, unknown>).window = { Capacitor: { isNativePlatform: () => true } };
    expect(isNative()).toBe(true);
  });

  it('桥在但方法没实现（旧版壳）也判 false，不许抛', () => {
    (globalThis as Record<string, unknown>).window = { Capacitor: {} };
    expect(isNative()).toBe(false);
  });
});
