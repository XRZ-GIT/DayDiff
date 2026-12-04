# 知识库（K1 人工种子 + K2 场景模板）

把「不同年龄、不同职业的人一天会干什么，以及他们嘴上怎么说这件事」整理成分类器能直接读的数据。
对应 [docs/analytics.md](../analytics.md) §4.4 的 K1/K2 两个增长通道、§4.5 的治理规则、§7 的表结构；
模糊表达判定样例对应 [docs/PRD.md](../PRD.md) §4.7 的具体度打分与 §3.0 的结局推断。

## 1. 文件

| 文件 | 作用 | 规模 |
|---|---|---|
| [taxonomy.json](./taxonomy.json) | 封闭枚举：顶层方面、通用子层、模板注入子层、verb_class、routine_category、flags、官方时长锚点 | 44 个 aspect id |
| [core.json](./core.json) | K1 通用层：任何人都会干的事 | 37 事务 / 315 词条 |
| [presets/*.json](./presets) | K2 人群层：12 个 persona，各 ~25 事务 | 298 事务 / 2177 词条 |
| [vague.json](./vague.json) | 模糊表达专章：缺口维度、30 个样例、 negation→结局、跨方面撞词、录入规则 | 30 条 vague_term |
| [build.mjs](./build.mjs) | 校验 + 生成器 | — |
| dist/seed.sql | 直接 `sqlite3 app.db < dist/seed.sql`（给 CLI 验收用） | aspect 44 / lexicon 2492 / entity 307 / entity_alias 1169 / lexicon_conflict 23 / vague_term 30 |
| dist/kb.json | 装载器用的紧凑形态（234KB，gzip 45KB），免浏览器解析 752KB SQL | 同上，大表用「列名 + 定长数组」 |
| dist/needs-review.md | 待裁决与已裁决记录 | 别名争用 0、跨顶层冲突 25、entity 跨顶层 4 |
| dist/build-report.json | 机器可读的规模与配额快照 | — |

```bash
node docs/kb/build.mjs     # 枚举越界、子层超限、词表超上限 → 退出码 1
```

**QMind 镜像**：8 个分册已上传到知识库「日常行为」的目录 `日常行为知识库 v1（13 人群・335 事务）`，供检索/问答使用。
`node docs/kb/export-md.mjs` 会重新渲染 `dist/qmind/*.md`（总览、分类体系、通用层、四本人群册、模糊表达专章）；
改了 JSON 之后重新导出并覆盖同名分册，编号即上传顺序。

## 2. 一行的形状

```json
{"activity":"跑步","entity":"跑步","aliases":["有氧跑","慢跑"],
 "aspect":"health/exercise","verb_class":"other","category":"habit","minutes":40,
 "flags":["daily","easy_defer","easy_overrun"],
 "terms":["跑步","晨跑","夜跑","跑5公里","跑个5k","跑步30min","慢跑半小时","刷圈"],
 "ambiguity":"「刷圈」在泳池是游泳，在路上才是跑步——靠 entity 分"}
```

- `aspect` 决定 S1（哪些方面投入不足）往哪个桶里算；`entity` 决定 S2/S3 的「同一件事排了 3 次」能不能收敛。**双轴是 N2 的既定决策**：aspect 粗到够看趋势，entity 细到能追人追事。
- `terms` 是这个事务的转述说法（≥3，≤24 字符，越口语越好，带数字/单位的写法按 §4.1 归一）。
- `minutes` 是计划时长，来自官方锚点或该人群的真实作息，不是拍的。
- `flags` 供判据取用：`daily/weekly/monthly/occasional` 定周期底图，`easy_defer/easy_overrun/easy_forget` 定该问什么，`high_confusion` 标记「这词会跨方面，必须靠 entity/角色消歧」。

## 3. 覆盖

13 个**蒸馏层**（原名"人群"）：core + 高中/本科/研究生 + 网约车与工地轮班/全职家长/退休 + 初级职员/程序员/管理者/销售个体 + 医护/教师。**11-24 起运行时不再让用户选自己属于哪一层**：这 13 层只是蒸馏来源，装载时按 `persona_template` 折算成 4 个底图模板层（campus / labor / office / service），用户铺了哪份底图就多认哪一层的词。
335 事务、2492 词条、307 entity。按顶层方面分布：study 1444、life 380、admin 304、health 239、social 117、other 8。

时长按《第三次全国时间利用调查公报》（2024-10-31，13 个活动大类）校准，锚点连同细项写在 `taxonomy.official_anchor` 里，
并记了 2026-09 第四次调查已入户、大类拟扩到 25 个这一事实：**换锚点必须按 §4.5 规则5 重置对比基线**，否则同比是在拿两套口径比。

## 4. 装载与成本

`lexicon` / `entity_alias` 是**设备端本地查表**（`src='preset'`，命中即 `src='dict'`），不进 prompt，零成本。
真正上模型的只有：6 个顶层 + 当前模板可见的子层（≤11 个）+ 5 个动词类 + 8 个周期类 + 判定规则，**约 30 个标签** —— 与人群数无关。
所以扩人群不会推高年成本（<¥1 上限的约束仍然成立），扩的只是本地词表；`hits` 字段用来按 §4.4 瘦身。
`seed.sql` 里 core 行的 `confirmed=1`（人工种子不可被模型覆盖），人群行 `confirmed=0`（允许 K4 回流修正）。

一台真机只启用一层（core ＋ 当前底图模板折算进来的那几层），**2026-11-24 实测**：lexicon 可见 **2393 条**（不铺底图，只剩 core）～ **2468 条**（campus 层最多；labor 2409、office 2401、service 2415）；别名表可见 **259–470 条**（core 打底 106：service 259、labor 324、campus 372、office 470）。
离全量 2492 还有一倍空间，离 §4.5 规则4 的 5000 上限更远 —— 人群翻倍也不会撞墙，撞墙的信号应该是 `hits=0` 的词变多。

## 5. 子层配额：本层对 §4.5 规则6 的重解释（待回填进 analytics.md）

规则6 原文「每父 ≤12 个子方面」如果按**全库静态计**，多模板产品必然撞墙：study 加完 exam/lab/wait 就到 12，
office 想加「公务出差」时被明确挡住了（office.json 上一轮的原始提案就是这么写的）。
但 §4.3 明写「子层由场景模板注入」，用户在任一时刻看到的树只有 **通用层 + 当前模板注入层**。
所以本库按后一种口径实施，并把结论写死在数据里：

- `aspects` = 通用层（任何人群都能用）；`preset_aspects` = 模板注入层（`aspect.preset_id` 记录归属，同一子层可被多个模板共用）。
- `persona_template` 把 preset 映射到模板；`core` 例外，作为主词典可见全部子层。
- 构建时按 `模板|父层` 校验 ≤12，超限报错。当前最紧的是 campus 下 study 11/12，其余 study 10/12、admin 6/12、life 7/12。

**这是文档级改动，不是代码级**：analytics.md 正在被并行编辑，所以这里只记录口径，不动那份文档。

## 6. 子层提案裁决记录

| 提案 | 结论 | 理由 |
|---|---|---|
| `study/exam` | 批准（campus+service 注入） | 考试有外部评分、有出分日，S2 里「考试类老完不成」和「复习不够」是两个不同的病 |
| `study/lab` | 批准（campus 注入） | 实验室有场地和排队约束，等待时间与动手时间必须分开算 |
| `study/wait` | 批准（labor 注入） | 窝工待料/听单空驶不是休息也不算交付；塞进 study/ops 会让 S4 把平台派单的锅算成个人低效 |
| `study/travel` | 批准（office 注入） | 出差是一天 480 分钟的整块工作日。留 life/commute 的代价：S1 把生活占比抬高、劳动就业时长反而偏低 |
| `admin/hr` | 批准，且**升为通用层** | 招人/面试/绩效校准/离职谈话/带教既不是沟通也不是办材料；求职侧（campus）也需要它，所以不进模板层。office 6 行、campus 1 行已改向 |
| `life/tutor` | 驳回 | 官方口径把学习辅导计入「陪伴照料家人」；孩子的科目留在 entity 上，家长的 S1 不该因为孩子上课就涨一块「学习」 |
| `study/client` | 驳回 | N2 双轴已经用 entity 给出客户维度，S2/S3 能查「在这个客户身上花了多少时间」，不需要为关系对象开子层 |
| `social/work` | 驳回 | 同事局与私人局的真实差别是「参与者集合 + 是否可拒绝」，那是 entity 与 flags 的属性。按关系开子层，接下来就得开 social/family、social/friend，树按关系爆炸而不是按投入性质爆炸 |

角色规则（同一句话因身份落到不同 aspect）已写进数据而不是提示词：`study/class` 只给**坐在场学习的人**，
教师授课/医生接诊是 `study/ops`；被评者的述职与评审会的答辩都在 `admin/hr`，靠 entity 分；打车默认乘客 `life/commute`，
司机接单是 `study/ops`。这类判断共 **205 处 `ambiguity` 注记**（core 1、campus 35、labor-care 66、office 65、prof-service 38），是给 K4 回流和后续人工复核留的锚，不是注释。

## 7. 两条真实 schema 缺口（别藏，评审会问）

1. **`vague_term` 表在 analytics.md §7 不存在。** 模糊表达专章需要落库（缺口维度、探测话术、具体度上限），
   build.mjs 目前自带一句 `CREATE TABLE IF NOT EXISTS vague_term(...)` 并在 seed 里标了「待确认」。要么并进 §7，要么改成 `setting` + JSON 存。
2. **`entity_alias` 主键已从裸 `alias_norm` 改为 `(alias_norm, preset_id)`**（本层已实施，analytics.md §7 第 444 行待同步）。
   原口径下 entity 按人群分、别名映射却全局唯一 → 两个人群抢同一个别名只能留一个胜者。
   改复合键后 **55 条争用里 54 条自动消解**（那本就是 README 早先判定的「两个人群不会同时启用」），
   真机一个底图模板层只载一份，解析顺序 `manual > 当前那一层 > core`（`active_preset` 已删）；
   剩 1 条是同一人群内的真冲突——硕博的裸词「paper」同时挂在 文献 与 论文 上。
   按 §8 的口径**改词而不是改优先级**：两边都摘掉这个别名并标 `high_confusion`，
   让裸「paper」落到 L-1 由模型按动词判（看paper→read，写paper→deliverable）——静默合并会把「读了 3 篇」算成「写了 3 篇论文」，S2 直接失真。
   代价：别名行数 1075 → 1169（74 个共享别名各自成行），本地查表多 94 行，无模型成本。

## 8. 待人工处理

- `dist/needs-review.md` 第 2 节的 25 条跨顶层冲突已写入 `lexicon_conflict`，**不投票**：运行时 UI 问一次，答完 `confirmed=1`（§4.5 规则2）。
- 第 1 节现计数为 0：复合主键实施后只剩「同一人群内争用」，而那条（paper）已按改词解决。
  后续若再出现，同样改 `presets/*.json` 的 `aliases`，不要回退优先级规则。
- 106 条 warn 主要是「这行没有 flag」和「子层覆盖 core」，不阻塞构建；K4 回流跑起来之后，`hits=0` 的行应该比 warn 更值得看。

## 9. 构建期的一个真 bug：小数点被吃掉（已修，app 与生成器同步）

`normalize()` 原顺序是「单位归一 → 去空白标点」，但剥标点会把小数点一起剥掉：
`跑步1.5小时` 先变成 `跑步15小时`，再折成 **`跑步900min`**（15 小时）。
修法是小数点占位保护，且单位归一必须排在去标点**之前**。
`src/core/normalize.ts` 与 build.mjs 必须逐字一致，由 `scripts/check-kb-parity.mjs` 用全库词条对拍，不一致就红。
影响面测过：全库只有 `今天1.5个工` 一条的键真正变化（2492 条总数不变），所以不必重置 K1 种子。
这个 bug 值得留在文档里——它是「归一层自己不进模型、错了也没人看得见」的典型：错的是**键**，不是某次判读。
