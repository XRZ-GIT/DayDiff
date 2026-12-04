import { afterEach, expect, it, vi } from 'vitest';
import { getModelSettings, organizeReport, type SmartReportInput } from '../db/llm';
import { loadSmartReport } from './smartReport';

vi.mock('../db/llm', async importOriginal => ({
  ...await importOriginal<typeof import('../db/llm')>(),
  getModelSettings: vi.fn(),
  organizeReport: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('同一期失败后可重试，并发复用同一请求，成功结果才持久缓存', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value) });
  vi.mocked(getModelSettings).mockResolvedValue({
    url: 'https://example.test/v1', model: 'fixture', providerId: 'custom', key: '', spent: 0, budget: 5, history: [],
  });
  const answer = { groups: [{ label: '差旅结算', ids: [1, 2] }], highlight: 1, blocker: null, review: null };
  vi.mocked(organizeReport).mockResolvedValueOnce(null).mockResolvedValue(answer);
  const input: SmartReportInput = { goals: ['补登车票', '提交发票'].map((title, index) => ({
    key: String(index), title, categories: [], examples: [], done: 1,
  })), risks: [], reviews: [] };
  expect(await loadSmartReport(input, 'this-week')).toEqual({ status: 'failed' });
  expect(storage.size).toBe(0);
  const ready = { status: 'ready', value: answer };
  expect(await Promise.all([loadSmartReport(input, 'this-week'), loadSmartReport(input, 'this-week')])).toEqual([ready, ready]);
  expect(await loadSmartReport(input, 'this-week')).toEqual(ready);
  expect(organizeReport).toHaveBeenCalledTimes(2);
});
