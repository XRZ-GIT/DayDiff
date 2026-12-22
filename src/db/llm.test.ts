import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAll, get, settingGet } from './db';
import { commitQuickLog, quickDraft } from './day';
import { settleDay } from './diff';
import { getModelSettings, modelSuggestionAvailable, saveLlm, suggestTaskCategory, suggestTaskLink, testModelConnection } from './llm';
import { suggestSharedGoal, suggestSteps, weeklyStory, draftReport, suggestPlanWindow, suggestActivityGroup, suggestReportQuery, suggestReportReview } from './llm';
import { parseRoutineNL } from './routine';
import { planNewTask } from './task';

const config = {
  providerId: 'custom', model: '', url: 'http://127.0.0.1:9090/ask', key: 'test-key', budget: '1',
};

beforeEach(async () => { await clearAll(); });
afterEach(() => vi.unstubAllGlobals());

function mockReply(label: string) {
  const transport = vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify({ label }), { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', transport);
  return transport;
}

describe('模型使用边界', () => {
  it('按需查找目标只发已展示的名称，限制候选数量，拒绝越界编号', async()=>{
    const send=mockReply('2');
    const choices=Array.from({length:10},(_,i)=>'候选'+i);
    expect(await suggestSharedGoal('申请材料',choices)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await saveLlm(config);
    expect(await suggestSharedGoal('申请材料',choices)).toBe(1);
    const body=JSON.parse(String(send.mock.calls[0][1].body));
    expect(body.task).toBe('task-goal');
    expect(JSON.parse(body.text)).toEqual({title:'申请材料',choices:choices.slice(0,8).map((text,i)=>({option:String(i+1),text}))});
    send.mockImplementationOnce(async()=>Response.json({label:'9'}));
    expect(await suggestSharedGoal('申请材料',choices)).toBeNull();
  });
  it('建议步骤只发送名称，丢弃无效响应和链接',async()=>{
    const send=mockReply('{"steps":["查找材料","核对数据"]}');
    expect(await suggestSteps('交报告')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await saveLlm(config);
    expect(await suggestSteps('交报告')).toEqual(['查找材料','核对数据']);
    expect(JSON.parse(String(send.mock.calls[0][1].body)).text).toBe('交报告');
    send.mockImplementationOnce(async()=>Response.json({steps:['http://invalid.example']}));
    expect(await suggestSteps('交报告')).toBeNull();
  });
  it('故事只按合法编号重组本机片段，不能写入模型补充的事或数字', async () => {
    const transport = mockReply('{"opening":1,"order":[2,1],"link":1,"text":"臆测10件"}');
    const scenes = ['完成了阅读', '推进了报告'];
    expect(await weeklyStory(scenes)).toBeNull();
    await saveLlm(config);
    expect(await weeklyStory([])).toBeNull();
    expect(await weeklyStory(Array(7).fill('重复'))).toBeNull();
    expect(transport).not.toHaveBeenCalled();
    expect(await weeklyStory(scenes)).toBe('翻开这一周的账本，你推进了报告。你还完成了阅读。');
    const body = JSON.parse(String(transport.mock.calls[0][1].body));
    expect(body.task).toBe('report-story');
    expect(JSON.parse(body.text).scenes).toEqual(scenes);
    expect((await getModelSettings()).history[0]?.purpose).toBe('每周生活故事');
    for (const order of [[1, 1], [3], [0], [], ['1'], [1.5]]) {
      transport.mockImplementationOnce(async () => Response.json({ opening: 1, order, link: 1 }));
      expect(await weeklyStory(scenes)).toBeNull();
    }
    transport.mockImplementationOnce(async () => new Response('你做了十件事'));
    expect(await weeklyStory(scenes)).toBeNull();
  });
  it('建议时段只发送本次输入，拒绝窗口以外的指令', async () => {
    await saveLlm(config);
    const transport = mockReply('晚上');
    expect(await suggestPlanWindow('晚饭后散步')).toBe('晚上');
    const body = JSON.parse(String(transport.mock.calls[0][1].body));
    expect(body.text).toBe('晚饭后散步');
    expect(body.task).toBe('plan-window');
    transport.mockImplementationOnce(async () => new Response('直接创建明天三点的日程'));
    expect(await suggestPlanWindow('找个时间')).toBeNull();
  });
  it('报告建议限定在给出的编号或查询条件，周报草稿只提交选中的文字', async () => {
    const transport = mockReply('1');
    await saveLlm(config);
    expect(await suggestActivityGroup('给客户回邮件', ['客户沟通', '内部核对'])).toBe(0);
    transport.mockImplementationOnce(async () => new Response('3'));
    expect(await suggestReportReview(['调整估时', '减少顺延'])).toBeNull();
    transport.mockImplementationOnce(async () => new Response('this-month:repeated-shifts'));
    expect(await suggestReportQuery('这个月哪里反复顺延')).toEqual({ range: 'this-month', status: 'repeated-shifts' });
    transport.mockImplementationOnce(async () => new Response('另一个月:repeated-shifts'));
    expect(await suggestReportQuery('没有明确时间')).toBeNull();
    transport.mockImplementationOnce(async () => new Response('本周做成资料核对。'));
    expect(await draftReport(['做成资料核对'], '下周复查')).toBe('本周做成资料核对。');
    const payload = JSON.parse(String(transport.mock.calls[4][1].body));
    expect(JSON.parse(payload.text)).toEqual({ facts: ['做成资料核对'], next: '下周复查' });
    expect((await getModelSettings()).history).toHaveLength(5);
  });
  it('即使连接已保存，排期、补记预览、日常解析和结账也全程使用本地规则', async () => {
    const transport = mockReply('health');
    await saveLlm(config);
    expect(await modelSuggestionAvailable()).toBe(true);
    const date = '2026-11-28';
    const plan = await planNewTask({ title: '待合并的资料', id: 'local-task' }, date);
    expect(plan.ok).toBe(true);
    const draft = await quickDraft('13:00-13:30 校对了几页资料', date);
    await commitQuickLog({ date, text: draft.parse.text, minutes: 30, start_min: 780, end_min: 810, task_id: null });
    expect(parseRoutineNL('每周三 19:30 健身 90 分钟', date).ok).toBe(true);
    const result = await settleDay(date, { confirm: true });
    expect(result.report.narrative).toBe(result.result.narrative);
    expect(transport.mock.calls.filter(([url]) => url === config.url)).toHaveLength(0);
    expect((await getModelSettings()).history).toEqual([]);
  });

  it('主动分类只提问标题，分类结果由保存时带入', async () => {
    const transport = mockReply(' HEALTH ');
    await saveLlm(config);
    const title = '新建跑步计划';
    const aspect = await suggestTaskCategory(title);
    expect(aspect).toBe('health');
    expect(await get('task', 'test-category')).toBeUndefined();
    const [url, request] = transport.mock.calls[0];
    expect(url).toBe(config.url);
    expect(JSON.parse(String(request.body))).toEqual({ task: 'j1-aspect', text: title,
      vocab: ['study', 'work', 'admin', 'life', 'health', 'social', 'family', 'other', 'none'] });
    const newPlan = await planNewTask({ id: 'test-category', title, aspect }, '2026-11-29');
    expect(newPlan.ok).toBe(true);
    expect((await get('task', 'test-category'))?.aspect).toBe('health');
    expect(await settingGet('llm_trace')).not.toContain(title);
    expect((await getModelSettings()).history[0]).toMatchObject({ purpose: '分类', ok: true });
  });

  it('主动关联优先发送相关的候选，最多八项且只使用临时编号', async () => {
    const transport = mockReply('1');
    await saveLlm(config);
    const candidates = Array.from({ length: 10 }, (_, i) => ({ id: 'local-id-' + i, title: '候选 ' + i }));
    candidates.push({ id: 'local-id-last', title: '整理周会笔记' });
    expect(await suggestTaskLink('刚完成整理周会的笔记', candidates)).toBe('local-id-last');
    const [, request] = transport.mock.calls[0];
    const payload = JSON.parse(String(request.body));
    const text = JSON.parse(payload.text);
    expect(text.description).toBe('刚完成整理周会的笔记');
    expect(text.candidates).toHaveLength(8);
    expect(text.candidates[0]).toEqual({ option: '1', title: '整理周会笔记' });
    expect(String(request.body)).not.toContain('local-id');
    transport.mockImplementationOnce(async () => new Response('9'));
    expect(await suggestTaskLink('刚完成的整理', candidates)).toBeNull();
    expect(await suggestTaskLink('无候选', [])).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('模型可以不作判断，标题无法区分的计划不交给模型选择', async () => {
    const transport = mockReply('none');
    await saveLlm(config);
    const choices = [{ id: 'a', title: '整理周报' }, { id: 'b', title: '整理周报！' }];
    expect(await suggestTaskLink('整理周报', choices)).toBeNull();
    expect(transport).not.toHaveBeenCalled();
    expect(await suggestTaskLink('整理周报', [...choices, { id: 'c', title: '复习英语' }])).toBeNull();
    const payload = JSON.parse(String(transport.mock.calls[0][1].body));
    expect(JSON.parse(payload.text).candidates).toEqual([{ option: '1', title: '复习英语' }]);
    expect(await suggestTaskCategory('处理一下')).toBeNull();
    expect((await getModelSettings()).history.every(entry => entry.ok === true)).toBe(true);
  });

  it('默认关闭，零费用上限暂停调用，关闭后清掉已存端点和密钥', async () => {
    const transport = mockReply('health');
    expect(await modelSuggestionAvailable()).toBe(false);
    expect(await testModelConnection()).toBeNull();
    await saveLlm({ ...config, budget: '0' });
    expect(await suggestTaskCategory('测试')).toBeNull();
    expect(await modelSuggestionAvailable()).toBe(false);
    await saveLlm({ ...config, providerId: '' });
    expect(await settingGet('llm_endpoint')).toBe('');
    expect(await settingGet('llm_key')).toBe('');
    expect(transport).not.toHaveBeenCalled();
  });

  it('越界的返回或请求失败都保留本地选择，连接测试使用固定示例', async () => {
    const transport = mockReply('自造类目');
    await saveLlm(config);
    expect(await testModelConnection()).toBeNull();
    expect(JSON.parse(String(transport.mock.calls[0][1].body)).text).toBe('晚上跑步三公里');
    transport.mockRejectedValueOnce(new Error('offline'));
    expect(await suggestTaskCategory('测试')).toBeNull();
    expect((await getModelSettings()).history.every(entry => entry.ok === false)).toBe(true);
  });
});
