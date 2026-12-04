/**
 * 底图模板（PRD §4.1「校园是模板，不是模型」）。
 * 模板只干一件事：预置一批 routine + 一个 anchor_date + 可选节次表。
 * 这里出现任何 if (campus) 的业务分支都算架构越界——轮班与家庭走的是同一段展开代码。
 */
import type { Parity, RoutineCategory } from '../types';

export interface TemplateRoutine {
  title: string;
  category: RoutineCategory;
  weekdays?: number[];
  week_parity?: Parity;
  /** 直接写 RRULE 正文（不含 RRULE: 前缀）；给了它就不看 weekdays */
  rrule?: string;
  /** 相对 anchor 的起始日偏移，用来把 4 周轮班错开 */
  start_offset?: number;
  weeks: number;
  start_time: string;
  end_time: string;
  location?: string;
  locked?: 0 | 1;
}

export interface ScenarioTemplate {
  id: string;
  label: string;
  /** 选完模板要说清「带入了什么」，不然用户不知道自己被分到了哪个场景 */
  hint: string;
  /**
   * 这套日常属于知识库的哪一层（docs/kb 的 4 个注入层）。
   * 删掉「人群」这一维之后（11-24 用户：不应该定义人群），词典可见范围只跟着模板走：
   * 通用层永远在，注入了哪一层就多认哪一层的词。
   */
  kb_layer: string | null;
  anchor_label: string;
  default_weeks: number;
  /** 节次表：录课时选「第 3-4 节」自动填时段（校园模板专有，别的模板留空） */
  periods?: { no: number; start: string; end: string }[];
  routines: TemplateRoutine[];
}

const cls = (title: string, weekdays: number[], start: string, end: string, extra: Partial<TemplateRoutine> = {}): TemplateRoutine =>
  ({ title, category: 'class', weekdays, start_time: start, end_time: end, weeks: 20, locked: 1, ...extra });

export const TEMPLATES: ScenarioTemplate[] = [
  {
    id: 'campus_uni',
    label: '本科课表（学期 20 周）',
    kb_layer: 'campus',
    hint: '带入 8 条周期日常 + 节次表；单双周用 INTERVAL=2 表达，不是校园专属字段。',
    anchor_label: '学期第 1 周周一',
    default_weeks: 20,
    periods: [
      { no: 1, start: '08:00', end: '08:45' }, { no: 2, start: '08:55', end: '09:40' },
      { no: 3, start: '10:00', end: '10:45' }, { no: 4, start: '10:55', end: '11:40' },
      { no: 5, start: '14:00', end: '14:45' }, { no: 6, start: '14:55', end: '15:40' },
      { no: 7, start: '16:00', end: '16:45' }, { no: 8, start: '16:55', end: '17:40' },
      { no: 9, start: '19:00', end: '19:45' }, { no: 10, start: '19:55', end: '20:40' },
    ],
    routines: [
      cls('高等数学 B', [1, 3, 5], '08:00', '09:40', { week_parity: 'odd', location: '一教 203' }),
      cls('线性代数', [1, 3, 5], '10:00', '11:40', { week_parity: 'even', location: '一教 203' }),
      cls('操作系统', [2, 4], '10:00', '11:40', { location: '二教 401' }),
      cls('数字电路实验', [3], '14:00', '17:00', { rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=WE', location: '电工楼 305' }),
      cls('体育（游泳）', [5], '16:00', '17:40'),
      { title: '课题组组会', category: 'meeting', weekdays: [2], start_time: '19:00', end_time: '21:00', weeks: 20, location: '信远楼 512', locked: 1 },
      { title: '晚自习', category: 'habit', weekdays: [1, 2, 3, 4], start_time: '19:00', end_time: '21:30', weeks: 20 },
      { title: '通勤（宿舍→教学楼）', category: 'commute', weekdays: [1, 2, 3, 4, 5], start_time: '07:35', end_time: '08:00', weeks: 20 },
    ],
  },
  {
    id: 'shift_rota',
    label: '三班倒（4 周一循环）',
    kb_layer: 'labor',
    hint: '早/中/夜三条日常各从循环的第 1/2/3 周起算，INTERVAL=4 自己转，不需要排班表。',
    anchor_label: '本循环第 1 周周一',
    default_weeks: 8,
    routines: [
      { title: '早班', category: 'shift', rrule: 'FREQ=WEEKLY;INTERVAL=4;BYDAY=MO,TU,WE,TH', start_offset: 0, weeks: 8, start_time: '07:00', end_time: '15:00', locked: 1 },
      { title: '中班', category: 'shift', rrule: 'FREQ=WEEKLY;INTERVAL=4;BYDAY=MO,TU,WE,TH', start_offset: 7, weeks: 8, start_time: '15:00', end_time: '23:00', locked: 1 },
      { title: '夜班', category: 'shift', rrule: 'FREQ=WEEKLY;INTERVAL=4;BYDAY=MO,TU,WE,TH', start_offset: 14, weeks: 8, start_time: '23:00', end_time: '07:00', locked: 1 },
      { title: '交接班', category: 'work', rrule: 'FREQ=DAILY', start_offset: 0, weeks: 8, start_time: '14:45', end_time: '15:15' },
    ],
  },
  {
    id: 'family_care',
    label: '家庭与接送',
    kb_layer: 'labor',
    hint: '接送、兴趣班、每周一次的家庭时间；把「必须出现」的格子先钉住，再往空隙里塞自己的事。',
    anchor_label: '本周周一',
    default_weeks: 12,
    routines: [
      { title: '送孩子上学', category: 'family', weekdays: [1, 2, 3, 4, 5], start_time: '07:40', end_time: '08:20', weeks: 12, locked: 1 },
      { title: '接孩子放学', category: 'family', weekdays: [1, 2, 3, 4, 5], start_time: '15:40', end_time: '16:20', weeks: 12, locked: 1 },
      { title: '兴趣班（钢琴）', category: 'family', weekdays: [6], start_time: '09:00', end_time: '10:00', weeks: 12, location: '少年宫 201' },
      { title: '家庭时间', category: 'family', weekdays: [7], start_time: '10:00', end_time: '12:00', weeks: 12 },
      { title: '买菜做饭', category: 'family', weekdays: [2, 4, 6], start_time: '17:30', end_time: '18:30', weeks: 12 },
    ],
  },
  {
    id: 'freelancer',
    label: '自由职业 / 客户例会',
    kb_layer: 'office',
    hint: '隔周客户例会 + 每天上午的写作时段 + 每月一次对账，剩下的时间全是空隙。',
    anchor_label: '本周周一',
    default_weeks: 12,
    routines: [
      { title: '写作时段', category: 'work', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', weeks: 12, start_time: '09:00', end_time: '11:00' },
      { title: '客户例会', category: 'meeting', rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU', weeks: 12, start_time: '14:00', end_time: '15:00', location: '线上' },
      { title: '月度对账', category: 'other', rrule: 'FREQ=MONTHLY;BYDAY=1MO', weeks: 12, start_time: '10:00', end_time: '11:30' },
    ],
  },
];

export const templateById = (id: string): ScenarioTemplate | undefined => TEMPLATES.find(t => t.id === id);

/** 模板 id → 知识库注入层；没导入了模板（或模板没挂层）就只剩通用层 */
export function kbLayerOf(templateId: string | null | undefined): string | null {
  return TEMPLATES.find(t => t.id === templateId)?.kb_layer ?? null;
}
