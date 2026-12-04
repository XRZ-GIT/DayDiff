// 把 docs/kb 渲染成 QMind 可导入的 Markdown：node docs/kb/export-md.mjs → dist/qmind/*.md
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KB = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(KB, 'dist/qmind');
const read = f => JSON.parse(fs.readFileSync(path.join(KB, f), 'utf8'));
const tax = read('taxonomy.json');
const core = read('core.json');
const vague = read('vague.json');
const presetFiles = fs.readdirSync(path.join(KB, 'presets')).filter(f => f.endsWith('.json')).sort();
const presets = presetFiles.map(f => ({ file: f, ...read('presets/' + f) }));
const stamp = new Date().toISOString().slice(0, 10);
fs.mkdirSync(OUT, { recursive: true });

const aspectLabel = new Map();
for (const [top, t] of Object.entries(tax.aspects)) {
  aspectLabel.set(top, t.label);
  for (const [sub, label] of Object.entries(t.sub)) aspectLabel.set(`${top}/${sub}`, `${t.label}/${label.split('（')[0]}`);
}
for (const m of Object.values(tax.preset_aspects || {}))
  for (const [id, label] of Object.entries(m)) aspectLabel.set(id, aspectLabel.get(id) || label.split('（')[0]);

const row = a => [
  `### ${a.activity}`,
  `- 方面：${a.aspect}（${aspectLabel.get(a.aspect) || a.aspect}）；动词类：${a.verb_class}；周期类：${a.category}；计划 ${a.minutes} 分钟`,
  `- 实体：${a.entity}${(a.aliases || []).length ? `（别名：${a.aliases.join('、')}）` : ''}`,
  `- 触发词：${a.terms.join('、')}`,
  a.flags?.length ? `- 标记：${a.flags.join(', ')}` : null,
  a.windows ? `- 常见时段：${[].concat(a.windows).join('；')}` : null,
  a.ambiguity ? `- 消歧：${a.ambiguity}` : null, ''
].filter(x => x !== null).join('\n');

const head = title => `> 来源：DayDiff 知识库 kb_version=${tax.kb_version}，导出于 ${stamp}。这份是分类器与对账引擎的种子数据，不是产品说明。\n\n# ${title}\n`;

const chapter = (title, lines) => fs.writeFileSync(path.join(OUT, title.file), head(title.name) + '\n' + lines.join('\n') + '\n');

// 00 总览：README 改写成不带本地链接的正文
const readme = fs.readFileSync(path.join(KB, 'README.md'), 'utf8')
  .replace(/\[([^\]]+)\]\(file:\/\/\/[^)]*\)/g, '$1')
  .replace(/^# .+$/m, '');
chapter({ file: '00-总览与裁决记录.md', name: '日常行为知识库 · 总览、口径与裁决记录' }, [readme.trim()]);

// 01 分类体系与官方锚点
const t1 = [head('分类体系（封闭枚举）与官方时长锚点')];
t1.push('## 顶层方面与子层\n');
for (const [top, t] of Object.entries(tax.aspects)) {
  t1.push(`### ${top} · ${t.label}\n`);
  for (const [sub, label] of Object.entries(t.sub)) t1.push(`- \`${top}/${sub}\`：${label}`);
  t1.push('');
}
t1.push('## 模板注入子层（随 active preset 加载）\n');
for (const [tpl, m] of Object.entries(tax.preset_aspects || {})) {
  t1.push(`### ${tpl}\n`);
  const ks = Object.keys(m);
  if (!ks.length) t1.push('- 无');
  for (const [id, label] of Object.entries(m)) t1.push(`- \`${id}\`：${label}`);
  t1.push('');
}
t1.push('## 人群 → 模板\n');
for (const [pid, tpl] of Object.entries(tax.persona_template || {})) t1.push(`- ${pid} → ${tpl || '通用层'}`);
t1.push('', '## 动词类\n');
for (const [k, v] of Object.entries(tax.verb_class)) t1.push(`- ${k}：${v}`);
t1.push('', '## 周期类\n');
for (const [k, v] of Object.entries(tax.routine_category)) t1.push(`- ${k}：${v}`);
t1.push('', '## 标记 flags\n');
for (const [k, v] of Object.entries(tax.flags)) t1.push(`- ${k}：${v}`);
t1.push('', '## 官方时长锚点（国家统计局第三次全国时间利用调查公报，2024-10-31）\n');
const oa = tax.official_anchor;
t1.push(oa.source, '', '| 活动大类 | 每日平均 |', '|---|---|');
for (const [k, v] of Object.entries(oa.day_avg)) t1.push(`| ${k} | ${v} |`);
t1.push('', '按人群：');
for (const [k, v] of Object.entries(oa.by_age)) t1.push(`- ${k}：${v}`);
t1.push('', oa.next_survey);
chapter({ file: '01-分类体系与官方锚点.md', name: '分类体系（封闭枚举）与官方时长锚点' }, t1);

// 02 通用层
chapter({ file: '02-通用层事务.md', name: '通用层事务词表（core，任何人都会干的事）' },
  [`共 ${core.activities.length} 条事务。`, '', ...core.activities.map(row)]);

// 03-06 人群分册
const groups = {
  campus: '03-校园人群.md',
  office: '04-职场人群.md',
  'prof-service': '05-专业服务人群.md',
  'labor-care': '06-劳动与照护人群.md'
};
const groupNames = {
  campus: '校园人群（高中 / 本科 / 研究生）',
  office: '职场人群（初级职员 / 程序员 / 管理者 / 销售个体）',
  'prof-service': '专业服务人群（医护 / 教师）',
  'labor-care': '劳动与照护人群（轮班零工 / 全职家长 / 退休）'
};
for (const [g, file] of Object.entries(groups)) {
  const d = presets.find(p => p.file === g + '.json');
  const lines = [];
  for (const p of d.personas) {
    lines.push(`## ${p.preset_id} · ${p.persona}${p.age_band ? `（${p.age_band}）` : ''}\n`);
    if (p.notes) lines.push(`> ${p.notes}\n`);
    lines.push(...p.activities.map(row));
  }
  chapter({ file, name: groupNames[g] }, lines);
}

// 07 模糊表达
const t7 = [];
t7.push('## 缺口维度（具体度 0-100 由 §4.7 四个 25 分项算）\n');
for (const [k, v] of Object.entries(vague.gap_dimensions)) t7.push(`- ${k}：${v}`);
t7.push('', '## 模糊词样例\n');
for (const v of vague.vague_terms) {
  t7.push(`### 「${v.term}」`);
  t7.push(`- 缺：${v.missing.join('、')}；候选：${v.candidates.join('、')}；具体度上限 ${v.concreteness_max}`);
  if (v.probe) t7.push(`- 追问：${v.probe}`);
  if (v.expect) t7.push(`- 期望落点：${v.expect}`);
  if (v.why) t7.push(`- 理由：${v.why}`);
  t7.push('');
}
if (vague.universal_verbs) {
  t7.push('## 万能动词\n');
  t7.push(`词表：${vague.universal_verbs.list.join('、')}\n`);
  t7.push(vague.universal_verbs.rule + '\n');
}
t7.push('## 否定与改口 → 结局\n');
t7.push('| 说法 | 结局 | 备注 |', '|---|---|---|');
for (const n of vague.negation_forms) {
  const m = n.maps_to || {};
  const extra = ['scope', 'reason', 'partial', 'shift_count'].filter(k => m[k] !== undefined).map(k => `${k}=${m[k]}`);
  t7.push(`| ${n.term} | ${m.state}${extra.length ? '（' + extra.join('，') + '）' : ''} | ${n.note || ''} |`);
}
t7.push('', '## 跨方面撞词（角色判定表）\n');
for (const c of vague.collisions) {
  t7.push(`### 「${c.term}」`);
  for (const f of c.forks || []) t7.push(`- ${f.when} → ${f.aspect}${f.category ? `（${f.category}）` : ''}`);
  t7.push(`- 规则：${c.rule}`);
  t7.push('');
}
if (vague.intake_rules) {
  t7.push('', '## 录入规则\n');
  for (const r of vague.intake_rules) t7.push(`- ${typeof r === 'string' ? r : r.rule || r.text}`);
}
chapter({ file: '07-模糊表达判定.md', name: '模糊 / 难归类表达判定（独立专章）' }, t7);

console.log(fs.readdirSync(OUT).map(f => `${f}\t${fs.statSync(path.join(OUT, f)).size}`).join('\n'));