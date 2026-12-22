import { beforeEach, expect, it, vi } from 'vitest';
import { exportFile } from './exportFile';

const mocks = vi.hoisted(() => ({ choose: vi.fn(), nativeSave: vi.fn(), toast: vi.fn() }));
vi.mock('./decision', () => ({ choose: mocks.choose }));
vi.mock('./toast', () => ({ toast: mocks.toast }));
vi.mock('../core/native', () => ({ isNative: () => true, nativeSave: mocks.nativeSave }));

beforeEach(() => vi.resetAllMocks());

it('取消导出不生成账本，也不写文件', async () => {
  const build = vi.fn();
  mocks.choose.mockResolvedValue(-1);
  await exportFile('test.csv', 'text/csv', build);
  expect(build).not.toHaveBeenCalled();
  expect(mocks.nativeSave).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each(['downloads', 'picker', 'share'])('导出到 %s，只在原生确认保存后提示成功', async destination => {
  mocks.choose.mockResolvedValue(['downloads', 'picker', 'share'].indexOf(destination));
  mocks.nativeSave.mockResolvedValue(destination === 'downloads' ? { location: '下载/DayDiff' } : { cancelled: true });
  await exportFile('图.png', 'image/png', () => 'YWJj', true);
  expect(mocks.nativeSave).toHaveBeenCalledWith('图.png', 'YWJj', 'base64', 'image/png', destination);
  expect(mocks.toast).toHaveBeenCalledTimes(destination === 'downloads' ? 1 : 0);
});

it('文件写入失败会显示应用内错误且不会提前提示成功', async () => {
  mocks.choose.mockResolvedValue(0);
  mocks.nativeSave.mockRejectedValue(new Error('空间不足'));
  await exportFile('账本.json', 'application/json', () => '{}');
  expect(mocks.choose).toHaveBeenLastCalledWith('导出未完成', '空间不足', []);
  expect(mocks.toast).not.toHaveBeenCalled();
});
