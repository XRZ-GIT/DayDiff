// 知识库构建：docs/kb/{taxonomy,core,vague}.json + docs/kb/presets/*.json → dist/seed.sql + dist/needs-review.md
// 用法：node docs/kb/build.mjs   （枚举越界、子层超限、规模超上限 → 非零退出码）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KB = path.dirname(fileURLToPath(import.meta.url));
const read = f => JSON.parse(fs.readFileSync(path.join(KB, f), 'utf8'));

const tax = read('taxonomy.json');
const core = read('core.json');
const vague = read('vague.json');
const presetDir = path.join(KB, 'presets');
const presetFiles = fs.existsSync(presetDir) ? fs.readdirSync(presetDir).filter(f => f.endsWith('.json')).sort() : [];
const presetData = presetFiles.map(f => ({ name: f, ...read('presets/' + f) }));
const personas = [core, ...presetData.flatMap(d => d.personas || [])];
const fileAspects = presetData.flatMap(d => [].concat(d.new_aspects || []).map(n => `${n.id}（父 ${n.parent}）— ${n.label} — ${n.why || '无理由'} 【文件级：${d.name}】`));
const fileDecided = presetData.flatMap(d => [].concat(d.aspect_decisions || []).map(n => `【${d.name}】${n.id} — ${n.verdict}：${n.note || ''}`));

// normalize(text)，对齐 analytics.md §4.1：全半角 + 小写 + 数字与单位归一 + 去空白标点
// 单位归一必须排在去标点之前，且小数点要保护：否则「1.5小时」被先去点成「15小时」，折算出 900min
const toHalf = s => s.replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
const DOT_PLACEHOLDER = '\u0001';
export function normalize(text) {
  let s = toHalf(String(text)).toLowerCase();
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:小时|h|hour)(?=\D|$)/g, (_, n) => `${Math.round(parseFloat(n) * 60)}min`);
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:分钟|min|分)(?=\D|$)/g, (_, n) => `${Math.round(parseFloat(n))}min`);
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:公里|km|千米)(?=\D|$)/g, (_, n) => `${n}km`);
  s = s.replace(/(\d)\.(\d)/g, `$1${DOT_PLACEHOLDER}$2`);
  return s.replace(/[\s\p{P}\p{S}]+/gu, '').split(DOT_PLACEHOLDER).join('.');
}

const SUB_CAP = 12;                   // §4.5 规则6 的「每父 ≤12 子层」按 通用层 + 当前模板注入层 计
const errors0 = [];
const aspects = new Map();            // id -> {parent,label,preset}，preset=null 即通用层
const genericSub = new Map();         // top -> Set(sub 短名)
for (const [top, t] of Object.entries(tax.aspects)) {
  aspects.set(top, { parent: null, label: t.label, preset: null });
  genericSub.set(top, new Set());
  for (const [sub, label] of Object.entries(t.sub)) {
    aspects.set(`${top}/${sub}`, { parent: top, label, preset: null });
    genericSub.get(top).add(sub);
  }
}
const injected = {};                  // template -> Set(完整 aspect id)
const injBy = new Map();              // aspect id -> Set(template)，同一子层可由多个模板共用
for (const [tpl, m] of Object.entries(tax.preset_aspects || {})) {
  injected[tpl] = injected[tpl] || new Set();
  for (const [id, label] of Object.entries(m)) {
    const top = String(id).split('/')[0];
    if (!aspects.has(top)) { errors0.push(`preset_aspects 的父层不存在：${id}（模板 ${tpl}）`); continue; }
    if (genericSub.get(top)?.has(id.split('/')[1])) { errors0.push(`子层重复（${id} 已在通用层，不必再注入）`); continue; }
    if (!injBy.has(id)) { aspects.set(id, { parent: top, label, preset: new Set() }); injBy.set(id, new Set()); }
    else if (aspects.get(id).label !== label) errors0.push(`同一子层 ${id} 在不同模板里标签不一致：${aspects.get(id).label} vs ${label}`);
    aspects.get(id).preset.add(tpl);
    injected[tpl].add(id);
    injBy.get(id).add(tpl);
  }
}
const allInjected = new Set(Object.values(injected).flatMap(s => [...s]));
const tplOf = pid => (tax.persona_template || {})[pid] ?? null;
const allowedFor = pid => {                           // core 是主词典，可见全部子层
  const s = new Set(aspects.keys());
  if (pid !== 'core') for (const id of allInjected) if (!injected[tplOf(pid)]?.has(id)) s.delete(id);
  return s;
};
const verbs = new Set(Object.keys(tax.verb_class));
const cats = new Set(Object.keys(tax.routine_category));
const flagSet = new Set(Object.keys(tax.flags));

const errors = errors0, warns = [], review = { alias: [], aspect: [], entity: [], pending: [], decided: [] };
const lexRows = new Map();     // norm_term -> row
const entRows = new Map();     // entity_id -> row
const aliasRows = new Map();   // `${alias_norm}\u0000${preset_id}` -> {an,eid,P,owner,pid}　复合主键见 kb/README §7 缺口2
const SEP = '\u0000';
const aliasSeen = new Map();   // alias_norm -> Set(preset_id)，用于统计「跨人群同别名」——复合键下这些不再算争用
const subRef = new Map();      // `${tpl}|${top}` -> Set(sub aspect) —— 上限按「当前人群能看到的那棵树」计
const topOf = a => String(a).split('/')[0];
const prioOf = p => (p.preset_id === 'core' ? 0 : 1);
const now = new Date().toISOString();
const sql = v => `'${String(v).replace(/'/g, "''")}'`;

const seenTpl = new Map();            // top -> Set(template) —— 用于统计每个模板实际注入的子层
for (const p of personas) {
  const P = prioOf(p);
  const tpl = tplOf(p.preset_id);
  const allow = allowedFor(p.preset_id);
  if (tpl === null && p.preset_id !== 'core') warns.push(`${p.preset_id} 没写进 taxonomy.persona_template，只能使用通用子层`);
  if (!p.persona || !Array.isArray(p.activities)) { errors.push(`persona 缺字段：${p.persona || p.preset_id}`); continue; }
  for (const n of p.new_aspects || []) review.pending.push(`${n.id}（父 ${n.parent}）— ${n.label} — ${n.why || '无理由'} 【${p.preset_id}】`);
  for (const n of p.aspect_decisions || []) review.decided.push(`【${p.preset_id}】${n.id} — ${n.verdict}：${n.note || ''}`);

  for (const a of p.activities) {
    const where = `${p.preset_id}/${a.activity}`;
    for (const f of ['activity', 'entity', 'aspect', 'verb_class', 'category', 'minutes', 'terms'])
      if (a[f] === undefined) errors.push(`${where} 缺字段 ${f}`);
    if (!a.terms) continue;
    if (!aspects.has(a.aspect)) errors.push(`${where} aspect 越界：${a.aspect}`);
    else if (!allow.has(a.aspect)) errors.push(`${where} 用了别的模板注入的子层 ${a.aspect}（本人群模板 ${tpl || '通用'}）——换人群后这个词查不到，§4.3 子层随模板加载`);
    else if (a.aspect.includes('/')) {
      const top = topOf(a.aspect);
      const key = `${tpl || '通用'}|${top}`;
      if (!subRef.has(key)) subRef.set(key, new Set());
      subRef.get(key).add(a.aspect);
      if (!seenTpl.has(top)) seenTpl.set(top, new Set());
      seenTpl.get(top).add(tpl || '通用');
    }
    if (!verbs.has(a.verb_class)) errors.push(`${where} verb_class 越界：${a.verb_class}`);
    if (!cats.has(a.category)) errors.push(`${where} category 越界：${a.category}`);
    if (!Number.isInteger(a.minutes) || a.minutes <= 0) errors.push(`${where} minutes 必须是正整数：${a.minutes}`);
    if (!(a.flags || []).length) warns.push(`${where} 没有 flag，S2/S3/S5 用不上这行`);
    for (const f of a.flags || []) if (!flagSet.has(f)) errors.push(`${where} flag 越界：${f}`);
    if (a.terms.length < 3) errors.push(`${where} terms 少于 3 条`);

    // ---- lexicon：norm_term 唯一 → 冲突必须有确定性的胜者
    for (const t of a.terms) {
      if (typeof t !== 'string' || t.length > 24) errors.push(`${where} term 过长：${t}`);
      const nt = normalize(t);
      if (!nt) { errors.push(`${where} term normalize 后为空：${t}`); continue; }
      const row = { term: t, nt, aspect: a.aspect, verb_class: a.verb_class, entity: normalize(a.entity), owner: p.preset_id, P };
      const prev = lexRows.get(nt);
      if (!prev) { lexRows.set(nt, row); continue; }
      if (prev.aspect === row.aspect && prev.entity === row.entity) continue;               // 完全同义，忽略
      if (topOf(prev.aspect) === topOf(row.aspect)) {
        if (row.P > prev.P && row.aspect !== prev.aspect) { lexRows.set(nt, row); warns.push(`${where} 子层覆盖 core：${t} ${prev.aspect}→${row.aspect}`); }
        else warns.push(`${where} 同顶层不同子层，保留 ${prev.owner} 的 ${prev.aspect}：${t}`);
        continue;
      }
      // 跨顶层：S1 会因此分裂，必须挂 lexicon_conflict 让用户裁一次（§4.5 规则2，不投票）
      review.aspect.push({ term: t, a: prev.aspect, b: row.aspect, from: `${prev.owner} ↔ ${row.owner}` });
      if (row.P > prev.P) lexRows.set(nt, row);
    }

    // ---- entity 与别名：别名是 PK，一个词只能指向一个 entity（§4.5 规则3，优先级高于任何词表扩充）
    const eid = normalize(a.entity);
    if (!entRows.has(eid)) entRows.set(eid, { name: a.entity, aspect: a.aspect, preset: p.preset_id });
    else if (topOf(entRows.get(eid).aspect) !== topOf(a.aspect))
      review.entity.push(`${a.entity}：${entRows.get(eid).aspect}（${entRows.get(eid).preset}）vs ${a.aspect}（${p.preset_id}）`);
    for (const al of [a.entity, ...(a.aliases || [])]) {
      const an = normalize(al);
      if (!an) continue;
      const key = an + SEP + p.preset_id;
      const claim = { an: an, eid: eid, owner: p.preset_id + '/' + a.entity, P: an === eid ? 2 : P, pid: p.preset_id };
      const has = aliasRows.get(key);
      if (!aliasSeen.has(an)) aliasSeen.set(an, new Set());
      aliasSeen.get(an).add(p.preset_id);
      if (!has) { aliasRows.set(key, claim); continue; }
      if (has.eid === eid) continue;
      // 复合键 (alias_norm, preset_id) 之后，只有同一人群内两个事务争同一个别名才算真冲突；跨人群同别名各自成行
      const tag = p.preset_id;
      if (claim.P > has.P) { aliasRows.set(key, claim); review.alias.push('「' + al + '」[' + tag + '] 原属 ' + has.owner + ' → 现判给 ' + claim.owner + '（' + (claim.P === 2 ? '本名优先' : 'preset 优先') + '）'); }
      else review.alias.push('「' + al + '」[' + tag + '] 两个事务争用：' + has.owner + ' 保留，' + claim.owner + '需人工归并或改词');
    }
  }
}
const capView = {};                                   // `${tpl}|${top}` -> 可见子层数（静态树，与人群用了多少无关）
for (const [top, set] of genericSub) {
  const n = set.size;
  capView[`通用|${top}`] = n;
  if (n > SUB_CAP) errors.push(`通用层子层超限（§4.5 规则6）：${top} 定义了 ${n} 个 > ${SUB_CAP}`);
}
for (const [tpl, ids] of Object.entries(injected)) {
  for (const [top, gset] of genericSub) {
    const add = [...ids].filter(id => topOf(id) === top);
    const n = gset.size + add.length;
    capView[`${tpl}|${top}`] = n;
    if (n > SUB_CAP) errors.push(`模板 ${tpl} 下 ${top} 的可见子层 ${n} 个 > ${SUB_CAP}（通用 ${gset.size} + 注入 ${add.length}）：先合并，别先加`);
    else if (n === SUB_CAP) warns.push(`模板 ${tpl} 下 ${top} 已封顶 ${SUB_CAP}/${SUB_CAP}：再提子层必须先合并一个`);
  }
}
if (lexRows.size > 5000) errors.push(`lexicon 超过 5000 条上限：${lexRows.size}（缺归并，不是缺词）`);

const rows = personas.reduce((n, p) => n + (p.activities || []).length, 0);
const out = [];
out.push(`-- 由 docs/kb/build.mjs 生成，勿手改。kb_version=${tax.kb_version}，构建于 ${now}`);
out.push('-- 人群 ' + personas.length + '，事务 ' + rows + '，词条 ' + lexRows.size + '，entity ' + entRows.size + '，别名 ' + aliasRows.size + '，待裁决 ' + (review.alias.length + review.aspect.length + review.entity.length));
out.push('-- 建表口径：entity_alias 主键 = (alias_norm, preset_id)，见 docs/kb/README.md §7 缺口2；analytics.md §7 的第 444 行需同步');
out.push('BEGIN;');
out.push(`INSERT OR REPLACE INTO setting(key,value) VALUES ('kb_version',${sql(String(tax.kb_version))});`);
let sort = 0;
for (const [id, a] of aspects) {
  const ps = a.preset instanceof Set ? [...a.preset].sort().join(',') : a.preset;
  out.push(`INSERT OR IGNORE INTO aspect(id,parent_id,label,preset_id,sort) VALUES (${sql(id)},${a.parent ? sql(a.parent) : 'NULL'},${sql(a.label)},${ps ? sql(ps) : 'NULL'},${++sort});`);
}
for (const [id, e] of entRows)
  out.push(`INSERT OR IGNORE INTO entity(id,name,aspect,preset_id,created_at) VALUES (${sql(id)},${sql(e.name)},${sql(e.aspect)},${sql(e.preset)},${sql(now)});`);
for (const [, c] of aliasRows)
  out.push("INSERT OR REPLACE INTO entity_alias(alias_norm,preset_id,entity_id,src) VALUES (" + sql(c.an) + "," + sql(c.pid) + "," + sql(c.eid) + ",'preset');");
for (const r of lexRows.values())
  out.push(`INSERT OR REPLACE INTO lexicon(norm_term,display,aspect,verb_class,entity,src,hits,confirmed,updated_at) VALUES (${sql(r.nt)},${sql(r.term)},${sql(r.aspect)},${sql(r.verb_class)},${sql(r.entity)},'preset',0,${r.owner === 'core' ? 1 : 0},${sql(now)});`);
const seenConflict = new Set();
for (const c of review.aspect) {
  const k = [c.term, c.a, c.b].join('|');
  if (seenConflict.has(k)) continue; seenConflict.add(k);
  out.push(`INSERT OR IGNORE INTO lexicon_conflict(norm_term,a,b,seen_cnt,resolved) VALUES (${sql(normalize(c.term))},${sql(c.a)},${sql(c.b)},1,0);`);
}
// vague_term 在 analytics.md §7 无对应表——本知识库自带最小定义，待确认
out.push('-- 待确认：analytics.md §7 无 vague_term 表，下面两行是知识库自带的最小定义');
out.push('CREATE TABLE IF NOT EXISTS vague_term(norm_term TEXT PRIMARY KEY, missing TEXT, candidates TEXT, concreteness_max INTEGER, probe TEXT, updated_at TEXT);');
for (const v of vague.vague_terms)
  out.push(`INSERT OR REPLACE INTO vague_term(norm_term,missing,candidates,concreteness_max,probe,updated_at) VALUES (${sql(normalize(v.term))},${sql(v.missing.join(','))},${sql(v.candidates.join(','))},${v.concreteness_max},${sql(v.probe || '')},${sql(now)});`);
out.push('COMMIT;');
fs.mkdirSync(path.join(KB, 'dist'), { recursive: true });
fs.writeFileSync(path.join(KB, 'dist/seed.sql'), out.join('\n') + '\n');

// ---- dist/kb.json：装载器（src/kb/loader.ts）直接吃的形态，避免浏览器解析 700KB SQL
// 大表用「列名 + 定长数组」压体积：lexicon 2.5k 行、alias 1k+ 行，对象形态会让次包翻倍
const conflictRows = [];
const seenC2 = new Set();
for (const c of review.aspect) {
  const k = [c.term, c.a, c.b].join('|');
  if (seenC2.has(k)) continue; seenC2.add(k);
  conflictRows.push([normalize(c.term), c.a, c.b]);
}
const kbJson = {
  kb_version: tax.kb_version, built_at: now,
  cols: {
    aspects: ['id', 'parent_id', 'label', 'preset_id'],
    entities: ['id', 'name', 'aspect', 'preset_id'],
    lexicon: ['norm_term', 'display', 'aspect', 'verb_class', 'entity', 'confirmed'],
    aliases: ['alias_norm', 'preset_id', 'entity_id'],
    conflicts: ['norm_term', 'a', 'b'],
    vague: ['norm_term', 'missing', 'candidates', 'concreteness_max', 'probe']
  },
  aspects: [...aspects].map(([id, a]) => [id, a.parent, a.label, a.preset instanceof Set ? [...a.preset].sort().join(',') : null]),
  entities: [...entRows].map(([id, e]) => [id, e.name, e.aspect, e.preset]),
  lexicon: [...lexRows.values()].map(r => [r.nt, r.term, r.aspect, r.verb_class, r.entity, r.owner === 'core' ? 1 : 0]),
  aliases: [...aliasRows.values()].map(c => [c.an, c.pid, c.eid]),
  conflicts: conflictRows,
  vague: vague.vague_terms.map(v => [normalize(v.term), v.missing, v.candidates, v.concreteness_max, v.probe || '']),
  // 缺口3：具象度条件1 的判据词表（PRD §4.7）必须随 kb 走，代码里不许再抄一份万能动词
  verbs: vague.universal_verbs,
  persona_template: tax.persona_template || {},
  personas: personas.map(p => ({ preset_id: p.preset_id, persona: p.persona, age_band: p.age_band || null, template: tplOf(p.preset_id), activities: (p.activities || []).length }))
};
fs.writeFileSync(path.join(KB, 'dist/kb.json'), JSON.stringify(kbJson));
const crossAlias = [...aliasSeen.values()].filter(s => s.size > 1).length;

const md = [];
md.push(`# 知识库待裁决清单（kb_version=${tax.kb_version}，${now}）\n`);
md.push(`生成自 build.mjs，勿手改。裁决方式：改 docs/kb/presets/*.json 的词条或 aspect，然后重跑构建。\n`);
md.push('\n## 1. 别名争用（' + review.alias.length + '）— §4.5 规则3，优先级最高\n' +
  'S2/S3 的「同一件事排了 3 次」全靠这里收敛；不合并就等于判据失效。\n' +
  '口径已按 README §7 缺口2 改为复合主键 (alias_norm, preset_id)：**下面只剩同一人群内两个事务争同一个别名**，这才是真冲突。\n' +
  '另有 ' + crossAlias + ' 个别名被 2 个以上人群使用，一台真机只启用一个 persona，运行时按 manual > active_preset > core 解析，不再需要合并。\n');
md.push(review.alias.map(x => `- ${x}`).join('\n') || '- 无');
md.push(`\n## 2. 跨顶层 aspect 冲突（${review.aspect.length}）— 已写入 lexicon_conflict，UI 让用户选一次\n`);
md.push(review.aspect.map(c => `- 「${c.term}」 ${c.a} ↔ ${c.b}（${c.from}）`).join('\n') || '- 无');
md.push(`\n## 3. entity 跨顶层（${review.entity.length}）— 同名事务被两个人群放进了不同方面\n`);
md.push(review.entity.map(x => `- ${x}`).join('\n') || '- 无');
const allPending = [...review.pending, ...fileAspects];
md.push(`\n## 4. 待裁决的子层提案（${allPending.length}）— 未生效，需在此批准或驳回\n`);
md.push(allPending.map(x => `- ${x}`).join('\n') || '- 无（提案已全部裁决，见第 5 节）');
const allDecided = [...review.decided, ...fileDecided];
md.push(`\n## 5. 已裁决记录（${allDecided.length}）— 已写进 taxonomy，改主意要连数据一起改\n`);
md.push(allDecided.map(x => `- ${x}`).join('\n') || '- 无');
md.push(`\n## 6. 子层配额（§4.5 规则6，口径＝通用层 + 当前模板注入层 ≤ ${SUB_CAP}）\n`);
md.push(Object.entries(capView).map(([k, v]) => `- ${k}：${v}/${SUB_CAP}${v > SUB_CAP - 2 ? ' ← 接近封顶' : ''}`).join('\n'));
fs.writeFileSync(path.join(KB, 'dist/needs-review.md'), md.join('\n') + '\n');

const byAspect = {};
for (const r of lexRows.values()) byAspect[topOf(r.aspect)] = (byAspect[topOf(r.aspect)] || 0) + 1;
const report = {
  kb_version: tax.kb_version, built_at: now, personas: personas.length, activities: rows, terms: lexRows.size,
  entities: entRows.size, aliases: aliasRows.size, alias_norms: aliasSeen.size, alias_shared_across_presets: crossAlias, by_top_aspect: byAspect,
  subs_referenced: Object.fromEntries([...subRef].map(([k, v]) => [k, v.size])),
  sub_cap_view: capView, sub_cap: SUB_CAP,
  alias_by_preset: review.alias.reduce((m, x) => { const k = (x.match(/^「[^」]*」\[(.*?)\]/) || [])[1] || '?'; m[k] = (m[k] || 0) + 1; return m; }, {}),
  review: { alias: review.alias.length, cross_top_aspect: review.aspect.length, entity: review.entity.length, pending_aspects: allPending.length, decided_aspects: allDecided.length },
  warns, errors,
  per_preset: personas.map(p => ({ preset: p.preset_id, persona: p.persona, age_band: p.age_band, rows: (p.activities || []).length, terms: new Set((p.activities || []).flatMap(a => a.terms.map(normalize))).size }))
};
fs.writeFileSync(path.join(KB, 'dist/build-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  personas: report.personas, activities: report.activities, terms: report.terms, entities: report.entities,
  aliases: report.aliases, by_top_aspect: report.by_top_aspect, subs_referenced: report.subs_referenced,
  review: report.review, alias_by_preset: report.alias_by_preset, alias_shared: crossAlias, sub_cap_view: capView, warns: warns.length, errors: errors.length,
  per_preset: report.per_preset.map(x => `${x.preset}:${x.rows} 事务/${x.terms} 词`)
}, null, 2));
if (errors.length) { console.log('\n错误：\n' + errors.slice(0, 40).join('\n')); if (globalThis.process) process.exitCode = 1; }
