/**
 * design §9 的可自动化验收（一条命令跑完，输出连命令一起可截图）：
 *   node scripts/check.mjs
 * 只写能真判的项；「真人 5 分钟」「深色无白闪」这类要人眼/录屏的，脚本只提示不假装通过。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const walk = (dir, out = []) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
};
const rel = p => relative(root, p).replace(/\\/g, '/');
const srcFiles = walk(join(root, 'src')).filter(p => /\.(tsx?|css)$/.test(p) && !rel(p).startsWith('src/theme/'));
const themeFiles = walk(join(root, 'src/theme')).filter(p => p.endsWith('.css'));
const results = [];
const add = (name, pass, detail) => { results.push({ name, pass, detail }); };

/* 1. 裸 hex：白名单文件制，theme 之外必须为 0 */
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const hexHits = [];
for (const f of srcFiles) {
  const text = readFileSync(f, 'utf8');
  const hits = text.match(HEX) ?? [];
  if (hits.length) hexHits.push(rel(f) + ': ' + hits.length);
}
add('rg "#[0-9a-fA-F]{3,8}" src/ 排除 theme', hexHits.length === 0, hexHits.join(', ') || '0 个文件命中');

/* 2. --hour 的字面值只能出现在 token 文件里 */
const PX = /\b(28|56|64)px\b/g;
const pxHits = [];
for (const f of srcFiles) {
  const hits = (readFileSync(f, 'utf8').match(PX) ?? []).length;
  if (hits) pxHits.push(rel(f) + ': ' + hits);
}
add('rg "28px|56px|64px" 排除 theme', pxHits.length === 0, pxHits.join(', ') || '0 处命中');

/* 3. 衬线字号闸门：用 --f-display 的规则不许出现 13px 档（§4.3） */
const serifBad = [];
for (const f of themeFiles) {
  const text = readFileSync(f, 'utf8');
  for (const block of text.match(/\{[^}]*\}/g) ?? []) {
    if (!block.includes('var(--f-display)')) continue;
    if (/--fs-meta|1[234]px/.test(block)) serifBad.push(rel(f) + ' → ' + block.trim().slice(0, 40));
  }
}
add('--f-display 只配 ≥15px', serifBad.length === 0, serifBad.join(' | ') || '全部合规');

/* 3b. 宋体集中在标题 token，正文与元信息沿用无衬线。 */
const serifBack = [];
for (const f of themeFiles) {
  readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    if (!/serif|Georgia|Songti|STSong|SimSun/.test(line)) return;
    if (line.includes('sans-serif') || /^\s*--f-display:/.test(line)) return;
    serifBack.push(rel(f) + ':' + (i + 1) + ' ' + line.trim().slice(0, 44));
  });
}
add('宋体只在标题字体 token 声明', serifBack.length === 0, serifBack.join(' | ') || '正文沿用无衬线');

/* 4. 动作白名单：detect.ts 里每个 action_id 都要在 UI 层出现过（闸门 4） */
const actBlock = /export const ACTIONS[^=]*= \{([\s\S]*?)\n\};/.exec(readFileSync(join(root, 'src/core/detect.ts'), 'utf8'))[1];
const ids = [...actBlock.matchAll(/'([a-z][\w.]+)':/g)].map(m => m[1]);
const uiText = walk(join(root, 'src/ui')).concat(walk(join(root, 'src/pages'))).map(f => readFileSync(f, 'utf8')).join('\n');
const deadActions = ids.filter(id => !uiText.includes(id));
add('闸门 4：每个动作都有按钮', deadActions.length === 0, deadActions.length ? '未接上：' + deadActions.join(', ') : ids.length + ' 个动作全部接上');

/* 5. 构建产物：0 字体文件 + 首包 gzip 预算 */
const distDir = join(root, 'dist');
if (!existsSync(distDir)) {
  add('vite build 产物检查', false, '先跑 npm run build');
} else {
  const dist = walk(distDir);
  // dist 是现成的就先量它，但过期产物不能当验收数字用（曾连着几轮把 10:28 的旧包报成实测）
  let newestSrc = 0;
  for (const f of walk(join(root, 'src'))) newestSrc = Math.max(newestSrc, statSync(f).mtimeMs);
  const builtAt = statSync(join(distDir, 'index.html')).mtimeMs;
  const cut = t => new Date(t).toISOString().slice(5, 19);
  add('dist 不是过期产物', builtAt >= newestSrc, '构建 ' + cut(builtAt) + ' ／ src 最后改动 ' + cut(newestSrc) + '（差 ' + Math.round((newestSrc - builtAt) / 60000) + ' 分钟）');
  const fonts = dist.filter(f => /\.(woff2?|ttf|otf|eot)$/i.test(f));
  add('dist 内 0 中文字体文件', fonts.length === 0, fonts.map(rel).join(', ') || '没有字体文件');
  const html = readFileSync(join(distDir, 'index.html'), 'utf8');
  const first = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+\.(?:js|css))"/g)].map(m => m[1]);
  const bytes = first.map(f => gzipSync(readFileSync(join(distDir, f))).length);
  const total = bytes.reduce((a, b) => a + b, 0);
  add('首页 JS+CSS gzip ≤ 200KB', total <= 200 * 1024, (total / 1024).toFixed(1) + ' KB（' + first.length + ' 个首屏资源）');
}

/* 6. 四态：每个页面都要有加载中 / 空态 / 出错兜底 */
const pages = walk(join(root, 'src/pages'));
const missing = pages.filter(f => {
  const t = readFileSync(f, 'utf8');
  return !(t.includes('Skeleton') && t.includes('EmptyState') || t.includes('toast('));
}).map(rel);
add('页面四态齐（骨架/空态/失败提示）', missing.length === 0, missing.join(', ') || pages.length + ' 个页面全覆盖');

/* 7. 不联网：src 里不许出现远程 fetch 目标（本地优先是批准过的架构分歧） */
const remote = srcFiles.filter(f => /fetch\(\s*['"`]https?:/.test(readFileSync(f, 'utf8')));
add('无远程请求', remote.length === 0, remote.map(rel).join(', ') || '全部数据在 IndexedDB');

/* 8. 界面文案零硬造词（PRD §3.1b）：这些内部口径只许活在注释与文档里，
   出现在用户看得见的行上就判失败——用户反馈⑥「这是生活化的软件，不是专业化的软件」。
   行级扫描：整行注释（// 或 * 开头）跳过，代码行里的中文串一律算给用户看的。
   11-24 晚又漏了两批到屏上：设置页印「知识库 2492 条词」「模型开销 ¥0.0000…偷偷烧 token」，
   报告卡角落印 `#S1`，用户直接问"结论探测器是什么"。词表从 4 个扩到 12 个，
   并把 core/detect.ts 的 JARGON 并进来（那里注释早写了"headline 与 UI 都不许出现"，一直没人执行）。
   只并含中文的几项：`adherence` 是字段名，出现在代码行不等于出现在屏上。 */
const BANNED = ['具象度', '清单轨', '守恒式', '额度', '探测器', '闸门', '模型开销', '知识库', '条词', '静默', '结论', '硬约'];
const coreJargon = (/export const JARGON = \[([^\]]*)\]/.exec(readFileSync(join(root, 'src/core/detect.ts'), 'utf8'))?.[1] ?? '')
  .split(',').map(x => x.trim().replace(/^['"]|['"]$/g, '')).filter(w => /[一-龥]/.test(w));
const BAN_ALL = [...new Set(BANNED.concat(coreJargon))];
const jargon = [];
for (const f of walk(join(root, 'src/pages')).concat(walk(join(root, 'src/ui')))) {
  const lines = readFileSync(f, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) continue;
    const hit = BAN_ALL.find(t => s.includes(t));
    if (hit) jargon.push(rel(f) + ':' + (i + 1) + ' 「' + hit + '」');
    if (/#\{[^}]*id\}/.test(s)) jargon.push(rel(f) + ':' + (i + 1) + ' 内部 id 上屏');
  }
}
/* 11-24 第二轮：运行时扫描抓到设置页还在印「对账结论」——它来自 core/reminder.ts 的
   `label:` 字段，不在 pages/ui 任何一行里，行级扫描天然看不见。补一遍 core 与 db 里
   所有会当文案用的字段（label/title/hint/text/name），只扫引号内的值，注释与键名不算。 */
const COPY_FIELD = /\b(?:label|title|hint|text|name)\s*:\s*'([^']*)'/g;
for (const f of walk(join(root, 'src/core')).concat(walk(join(root, 'src/db')))) {
  if (!/\.tsx?$/.test(f) || f.endsWith('.test.ts')) continue;
  const lines = readFileSync(f, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) continue;
    for (const m of s.matchAll(COPY_FIELD)) {
      const hit = BAN_ALL.find(t => m[1].includes(t));
      if (hit) jargon.push(rel(f) + ':' + (i + 1) + ' 「' + hit + '」在 ' + m[1]);
    }
  }
}
add('界面文案零硬造词', jargon.length === 0, jargon.join(' ') || BAN_ALL.length + ' 个内部词只在注释与文档');

/* 13. 对账分类的名字只许有一套词：core/charts.ts 的 ORDER 与 ui/TimeAxis.tsx 的 BUCKET_LABEL 各写一份，
   11-24 :5190 抓到同一个 unknown 在屏上有「待判／没判定／未确认」三个名字——用户问"这几个是一回事吗"。
   两处对不上就 FAIL，并指名是哪个桶。 */
const namePairs = (src, re) => Object.fromEntries([...src.matchAll(re)].map(m => [m[1], m[2]]));
const chartNames = namePairs(readFileSync(join(root, 'src/core/charts.ts'), 'utf8'), /\['(\w+)', '([^']+)'\]/g);
const axisNames = namePairs(readFileSync(join(root, 'src/ui/TimeAxis.tsx'), 'utf8'), /^\s*(\w+): \['bucket--\w+', '([^']+)'\]/gm);
const threeNames = Object.keys(chartNames)
  .filter(k => axisNames[k] && axisNames[k] !== chartNames[k])
  .map(k => k + '＝charts「' + chartNames[k] + '」/ TimeAxis「' + axisNames[k] + '」');
add('对账分类名只有一套词', threeNames.length === 0, threeNames.join(' | ') || Object.keys(chartNames).length + ' 个桶两处一致');

/* 14. 界面上不许再有「录入门槛」（PRD §4.7 11-24 改口径）：具象度退回幕后，只用于推荐排序与催办措辞。
   用户原话「我输入健身那就只记录健身进去」「『打算花多久、做到哪儿算完、第一步』这些就不该在前端出现」
   「不填时间无法记录也是不对的」。上一版把这套东西从 TaskPicker 拆了，GapSheet 那条路还留着拦截分支，
   所以这条检查扫的是整个界面层，不是某一个文件。 */
const NOENTRY = ['isPlannable', 'ConcretenessRing', '打算花多久', '做到哪算完', '才排得进', '排不进', '门槛', 'value={t.concreteness}'];
const stillGated = [];
for (const f of walk(join(root, 'src/pages')).concat(walk(join(root, 'src/ui')))) {
  const lines = readFileSync(f, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) continue;
    const hit = NOENTRY.find(t => s.includes(t));
    if (hit) stillGated.push(rel(f) + ':' + (i + 1) + ' ' + hit);
  }
}
add('界面上没有录入门槛', stillGated.length === 0, stillGated.join(' | ') || NOENTRY.length + ' 个门槛字样在 pages/ui 0 命中');

/* 15. 大模型只有接入点那一处会发请求（用户 11-25：「应能支持所有主流模型」——但入口必须只有一个，才好管它乱干/不干）。
   白名单：db/llm.ts（模型端点）、kb/loader.ts（取本机打包的 kb.json，不是远程）。 */
const LLM_OK = ['src/db/llm.ts', 'src/kb/loader.ts'];
const elsewhere = srcFiles
  .filter(f => !LLM_OK.includes(rel(f)) && /\bfetch\s*\(/.test(readFileSync(f, 'utf8')))
  .map(rel);
add('大模型只有 llm.ts 一处发请求', elsewhere.length === 0, elsewhere.join(', ') || 'fetch 只在 ' + LLM_OK.join(' + '));

/* 16. 不拿大模型当卖点（用户 11-25 选定边界）：界面文案与对外材料里不许出现「AI 加持／智能推荐／接了大模型」这类宣传话。
   设置页那一格是接入配置（用户明确问「在哪里接入」），不算宣传，但措辞只说「接哪一家」「默认不接」。 */
const HYPE = ['大模型驱动', 'AI 加持', 'AI 智能', '智能推荐', '接了大模型', 'AI 帮你算', '模型判定'];
const hype = [];
for (const f of walk(join(root, 'src/pages')).concat(walk(join(root, 'src/ui')))) {
  const lines = readFileSync(f, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) continue;
    const hit = HYPE.find(t => s.includes(t));
    if (hit) hype.push(rel(f) + ':' + (i + 1) + ' ' + hit);
  }
}
add('界面文案不宣传大模型', hype.length === 0, hype.join(' | ') || HYPE.length + ' 个宣传词 0 命中');

/* 17. 发布自包含（feature-gap §6.6）：src 不许跨仓相对引用，产物 dist 必须自己带着词典。
   本地永远发现不了这个雷——它只在发布当天变成 404。 */
const escapes = srcFiles.filter(f => /from '\.\.\/\.\.\/\.\.\//.test(readFileSync(f, 'utf8'))).map(rel);
const kbDistPath = join(root, 'dist', 'kb.json');
const kbSize = existsSync(kbDistPath) ? statSync(kbDistPath).size : 0;
const selfBad = []
  .concat(escapes.map(f => '跨仓引用 ' + f))
  .concat(kbSize > 200000 ? [] : ['dist/kb.json 缺失或过小 ' + kbSize + ' 字节']);
add('产物自包含（无跨仓引用，dist 带词典）', selfBad.length === 0, selfBad.join(' | ') || 'src 无 ../../../ 出仓 import，dist/kb.json ' + Math.round(kbSize / 1024) + ' KB');

/* 9. 弹层不许断言自己那个可空的 prop：Radix 关掉一层时还要再渲染一次，那一刻
   `gap` / `block` 这类 prop 已经是 null，`gap!.start` 等于向编译器撒谎、向用户给白屏
   （11-24 实测：GapSheet 在「说一件新的」里打完字点关闭 → 整棵树卸载）。
   只查这一类：`block.log!` 那种是 JSX 分支守好之后绕 TS 收窄写法，不是同一个风险，
   一刀切禁 `!` 会把 12 处安全代码拖进来，检查就没人当了。 */
const sheetSrc = readFileSync(join(root, 'src/ui/sheets.tsx'), 'utf8');
const nullable = [...new Set([...sheetSrc.matchAll(/^\s*(\w+)\??\s*:\s*[^|\n]*\|\s*null;?$/gm)].map(m => m[1]))];
const bangProps = [];
for (const f of walk(join(root, 'src/ui')).concat(walk(join(root, 'src/pages')))) {
  const lines = readFileSync(f, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) continue;
    const hit = nullable.find(p => new RegExp('\\b' + p + '!\\.').test(s));
    if (hit) bangProps.push(rel(f) + ':' + (i + 1) + ' ' + hit + '!');
  }
}
add('弹层不断言可空 prop', bangProps.length === 0,
  bangProps.join(' ') || '可空 prop ' + nullable.length + ' 个，全部走 early return');

/* 18. SW 的导航请求必须绕过 HTTP 缓存：index.html 没有哈希名，`fetch(req)` 默认会吃浏览器
   HTTP 缓存，于是整站可以一直停在旧版本上（11-26 线上 ?demo=1 铺不出数据，最可能就是
   这个：curl 拿到的是新产物，浏览器跑的是旧的）。带哈希的资源不在此列——它们换内容就换名字。 */
const swSrc = existsSync(join(root, 'public/sw.js')) ? readFileSync(join(root, 'public/sw.js'), 'utf8') : '';
const assetDir = join(root, 'dist/assets');
const workerPath = join(root, 'dist/sw.js');
const builtWorker = existsSync(workerPath) ? readFileSync(workerPath,'utf8') : '';
const bundles = existsSync(assetDir) ? walk(assetDir).filter(file=>/\.(js|css)$/.test(file)) : [];
const missingAssets = bundles.filter(file=>!builtWorker.includes(JSON.stringify(rel(file).slice('dist/'.length))));
add('离线清单覆盖全部页面脚本与样式', bundles.length>0 && !missingAssets.length && builtWorker.includes('...ASSETS'),
  missingAssets.length ? missingAssets.map(rel).join(' ') : bundles.length+' 个构建资源');
const navBlock = /req\.mode === 'navigate'[\s\S]{0,400}/.exec(swSrc)?.[0] ?? '';
add('SW 导航绕过 HTTP 缓存', /cache:\s*'no-cache'/.test(navBlock),
  navBlock ? (/cache:\s*'no-cache'/.test(navBlock) ? 'navigate 分支带 no-cache 重验证' : 'navigate 分支里没有 no-cache，index.html 会被 HTTP 缓存钉在旧版本') : 'public/sw.js 里找不到 navigate 分支');

/* 19. 报告的主单位是件（11-26 用户：「报告仍然是按 min 和 h 来的」）：环与日柱必须走件数版，
   分钟只许留在「时间上」那句补充、估时校准与时段热力里。这条防的是以后又把口径换回去。 */
const reportSrc = readFileSync(join(root, 'src/pages/Report.tsx'), 'utf8');
const byItem = /bucketCounts\(/.test(reportSrc) && /planActualByCount\(/.test(reportSrc);
const backToMin = /bucketSegments\(|planActualSeries\(/.test(reportSrc);
add('报告的主单位是件', byItem && !backToMin,
  backToMin ? 'Report.tsx 又用回分钟版（bucketSegments / planActualSeries）' : (byItem ? '环与日柱都读件数版' : 'Report.tsx 没有 bucketCounts / planActualByCount'));

const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0)));
let failed = 0;
console.log('design §9 自动验收 — ' + new Date().toISOString());
for (const r of results) {
  if (!r.pass) failed += 1;
  console.log((r.pass ? '  PASS  ' : '  FAIL  ') + pad(r.name, 40) + '  ' + r.detail);
}
console.log(failed ? '\n' + failed + ' 项未过' : '\n全部通过');
process.exit(failed ? 1 : 0);
