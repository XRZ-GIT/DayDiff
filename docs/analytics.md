# 历史事务的周期性分析 · 设计（M9）

> v0.3 ｜ 配套 `docs/PRD.md` §4.9 ｜ 2026-11-23
> v0.2：模型位置从"叙述"挪到"归类"；分析集合重排为 4 类直白清单；节奏到年；成本锚定 DeepSeek flash 全年 < ¥1。
> v0.3（本轮）：**新增 §3.0 结局推断**——"做完了忘了记"和"压根没做"在库里同形，必须先消歧；新增闸门 0（`record_trust`）、§10.1 追问预算、§4.4/§4.5 知识库构建与治理、§3.0.1 清单式计划。
> 本文的可执行部分是 §3（结局推断 + detector 判据）、§4（知识库）、§6（成本算式）、§7（表结构）。

---

## 0. "周期性分析"的三个歧义

| | 含义 | 处理 |
|---|---|---|
| P1 周期模式 | 历史里按周几/时段/方面重复出现的规律 | §3 的 D 组 |
| P2 周期任务 | 分析本身按节律跑：**日、周、月、年**（已确认） | §5 增量窗口 |
| P3 周期趋势 | 漂移、环比、突变点 | §3 的 E 组，P2 期 |

---

## 1. 该分析什么（已确认：直白、可信、外行一眼看懂、目的是提醒人）

### 1.1 闸门（全过才做）

0. ⭐ **记录可信度前置闸门**（v0.3 新增，其他 6 条的前提）——"没有记录"有两种相反的原因：**做完了忘了记** 和 **压根没做**。二者在数据库里长得一模一样（都是一条计划 + 零实录）。
   因此定义 `record_trust = confirmed_min / planned_min`，`unknown_min` 单独成列。
   **`record_trust < 0.6` 时，S1/S2/S4 一律不出结论**，只显示"这段时间有 X 件事你没确认做没做，先结个账我才有资格说话"。
   理由：对一次性事务，沉默是弱证据。用弱证据做"你老是完不成"的判断，被用户当场识破一次，整个分析模块的信任就没了。
1. **数据自证**——只依赖本库字段，不需要外部真相。
2. **样本量**——结论涉及实例 `n ≥ 5`；切片（方面、时段）单格 `n ≥ 3`，不足就明写"样本还不够"。
3. **可证伪**——点开证据 10 秒内能判断对不对。
4. **有承接动作**——产品里存在对应按钮，否则禁止生成（防说教）。
5. **显著**——越过噪声阈值才开口（完成率差 ≥12pp、比值偏离 ≥1.3）。
6. ⭐ **外行一眼看懂**（用户新增，最硬的一条）——结论必须满足：
   `≤25 字` + `含 1 个具体数字` + `1 个动作` + `零术语`。
   术语黑名单（禁止出现在 UI）：adherence、中位比值、分桶、置信区间、鲁棒、归一化、指纹。
   自检式："这句话发给一个没用过本 App 的人，他能立刻知道该干什么吗？"

### 1.2 首发分析集合（就是你点名的四类，其余全进实验池）

| 代号 | 用户要的 | 界面呈现形态 |
|---|---|---|
| **S0 总览** | "特定时间段所有事情完成得怎么样" | 一行大数字 + 一句人话：`本周计划 21h，做成 13h（62%）` |
| **S1 短板方面** | "在哪些方面存在不足" | 排行榜：按**方面**（学习/健康/杂务/科目…）排，最差的 1-2 个亮红 |
| **S2 老完不成** | "哪些东西老是完不成" | 清单：`「考研数学」排了 5 次，一次没做成` |
| **S3 能做成** | "哪些东西能顺利完成" | 清单（正面）：`「实验报告」3 次全按点完成` ← **必须做，只报坏消息的提醒工具会被卸载** |
| **S4 估时偏差** | 说好 40 分钟实际 70 分钟 | 卡片 + 一键"以后按 70 分钟排" |
| **S5 断记预警** | 你快放弃了 | 静默降门槛，不打扰 |

全部以**提醒卡**形式在对应结账时点弹出（见 §10），不是等人去翻报告页。

### 1.3 明确推到实验池（`detector.enabled=0`，不进首发）

分类别估时 A4、空计划 A3、假计划 A5、伪完成 B3、放弃未登记 B4、补上延迟 B5、高效时段 C1、底图挤压相关 C2、周几断裂 C4、计划外黑洞 D1、重点错位 D2、碎片化 D4、E 组趋势。

理由（也是判据示范）：这些要么**需要用户先理解产品机制才看得懂**（违反闸门 6），要么**带评判味而无动作**（违反闸门 4），要么**样本一小到就是噪声**（违反闸门 2）。留在库里是因为阈值调好后有价值，**不是因为舍不得**。

---

## 2. 四层流水线：模型只在 L-1，且只干一次

```
自由文本（task.title / log.note / 计划标题 / 粘贴的自然语言）
   │
▼ L-1 归一层 ★ 模型在这里 —— 文本 → ≤8 个可检查字段（category/aspect/verb_class/is_vague…）
   │   本地词典命中 = 0 token；未命中才批量调模型；结果写回词典，同样的话永不再问
▼ L0 指标层 —— SQL 物化 metric_daily/weekly/monthly/yearly，只读字段不读原文
▼ L1 规则层 —— detector：判据 + 阈值 → verdict + 证据 id + 动作 id ★ 结论在这里产生
▼ L2 语言层 —— 默认走模板句（0 token）；模型叙述为可选增强
▼ insight → reminder
```

**为什么这么改**：用户判断对了——这个产品的原始数据几乎全是自由文本，**真正的成本与真正的价值都在"把话变成字段"，不在"把字段变成话"**。而归类有个天然优点：**同一句话只需要归一次**（按文本指纹去重），叙述却没有稳定的复用单位。于是模型调用从"每次分析都要"变成"只在新词出现时才要"，成本结构完全不同。

铁律不变：**L1 才是判定者，模型不许下结论**；L2 关掉产品照常运转（模板句永远可用）。

---

## 3. Detector 详表（首发 6 条，可直接实现）

判据里的字段名对应 §7 表结构。所有窗口 `scope ∈ day|week|month|year`。

### 3.0 前置：一次性事务的结局推断（`infer_outcome`）

周期性日常（上课、上班）由底图自动成实，基本不存在漏记；**问题全在一次性事务**——当天或前几天写下"要干什么"，做完忘了记，或没做也没记。库里两者都是"1 条计划 + 0 条实录"。所以任何 detector 之前，先给每条未记录的 `plan_slot` 定一个结局态：

```
outcome ∈ { done           有直接实录
          | done_inferred  由排他/后继证据推定完成（低置信，需用户确认）
          | missed         有反向证据表明没做
          | unknown        证据不足 ← 默认态
          | dropped        用户显式放弃这个 task（任务层，进"一直没完成"）
          | excluded       用户裁定"这次的时段不算"（计划层，从分母剔除）← 与 dropped 不是一件事 }
```

**可用信号（只用本库已有数据，按证据强度排序）**

| 强度 | 信号 | 判据 | 推向 |
|---|---|---|---|
| 强 | 排他占用 | 计划时段 `[s,e]` 被另一条实录覆盖 ≥70% | `missed` |
| 强 | 后继事务 | 同 `entity` 的下游任务（如"论文初稿"→"改稿"）在该计划之后出现并完成 | `done_inferred` |
| 强 | 交付物命中 | `task.deliverable` 的关键词出现在后续任一条 log.note 里 | `done_inferred` |
| 中 | 再排 | 同一 task 之后又被排进计划（且未标 done） | `missed`（还会再排，说明没做成） |
| 中 | 当天记录密度 | 当天 `log_cnt < 该用户中位数×0.4` → 这天整体没在记 | `unknown`（当天全部未记录项一律不判 missed） |
| 中 | 过期未动 | 已过 `due_date` 且无 log、无重排、无 dropped | `missed`（弱） |
| 弱 | 显式确认 | 日终/回捞追问时用户点"做了/没做" | 覆盖上面所有结论，且**写入个人先验** |

**三条硬约束**

1. **`unknown` 是合法终态。** 产品不追求一事不漏——那正是全量时间记录 App 的死因。用户不答，就永远停在 unknown，只降可信度，不猜结论。
2. **`excluded` 是裁定，不是沉默。** 用户点「不计入」才产生，**同时从 `adherence` 与 `record_trust` 的分母里扣掉对应时段**；UI 上必须显示扣了多少（"本时段不计入 2 件"），否则分数变化看起来像 bug。**禁止提供"跳过"**——跳过会把沉默重新塞回分母，正是本轮纠正掉的错误。`excluded` 不改 `task.state`，也不进"一直没完成"。
3. **一天只问 3 条。** 日终 21:30 只追问「高影响且 unknown」的 ≤3 条（影响 = 计划时长 × 是否过 due）；其余 T+7 回捞一次，再其余静默转 unknown。**追问本身要有成本意识**：问太多 → 用户开始乱点 → 数据比不采更脏。
4. **个人化先验**：统计该用户历史上被确认"其实做了"的比例 `forget_rate`。他越常忘记，`missed` 的证据阈值越严。用 `outcome_prior` 表存，避免拿平均人的假设套个体。

```sql
-- 结局态落库（不进 plan_slot 主表，避免污染"要干"的原始事实）
CREATE TABLE outcome (
  plan_slot_id TEXT PRIMARY KEY,
  task_id TEXT, date TEXT NOT NULL,
  state TEXT NOT NULL,             -- done|done_inferred|missed|unknown|dropped|excluded
  confidence REAL NOT NULL,
  evidence_json TEXT NOT NULL,     -- 用了哪些信号 + 各自数值，UI 可展开
  decided_by TEXT NOT NULL,        -- signal|user
  updated_at TEXT NOT NULL
);
CREATE TABLE outcome_prior (key TEXT PRIMARY KEY, value REAL NOT NULL); -- forget_rate 等
```

### S0 总览 · 段内件做成率（11-26 改口径）
```
item_planned  = 进分母的事有几件（work 类，扣掉「不计入」；底图不算）
item_done     = 其中判成 做了／超时／提前 的有几件
score         = round(100 × item_done / item_planned)      ← 完成度按事件数，不按分钟
item_own      = 自己临时排的事有几件（自主日常不进）
item_settled  = 其中已判定完的有几件（「不计入」算已判定）
record_trust  = item_settled / item_own                    ← 闸门 0，与完成度同时显示
adherence     = done_min / planned_min                     （仍算，但只服务估时与时间构成，不再当"完成率"）
输出：planned_min, done_min, missed_min, unknown_min, excluded_min, adherence, record_trust,
      item_planned_cnt, item_done_cnt, item_own_cnt, item_settled_cnt, item_rate, timeless_cnt, timeless_min
呈现：「本周排 12 件，做成 8 件（67%）；时间上排了 10h、记到 7h12m；另有 4 件没确认做没做；2 件你判定不计入，已从分母扣除」
```
**为什么换**（用户 11-26 原话：「有时长的也应该按事件来计算，按时间计算是不合理的，有的事就是长有的事就是短」）：一件 10 分钟的打卡和一件 5 小时的复习在分钟口径里权重差 30 倍，做完 6 件短事会被显示成「完成度 20%」；而"做没做成"本来就是事件级事实，分钟只回答"花了多久"。
**"没确认"必须出现在总览第一行**，不能藏在二级页。它既是 S1-S5 的准入条件，也让用户知道分母干不干净。**它不是 detector，是 L0 直读。**

### S2 老完不成（判据已按 §3.0 收紧）
```
按 task 聚合窗口内：planned_cnt, done_cnt, missed_cnt, unknown_cnt
判据（全部满足）：
  planned_cnt >= 3
  AND done_cnt = 0
  AND missed_cnt >= 2              ← 关键：至少 2 次有反向证据，不是"没记录"
  AND unknown_cnt <= 1             ← 沉默不许超过 1 次，否则数据不够格下这个结论
  AND state != 'dropped'
排序：missed_cnt DESC, planned_cnt DESC，取前 3
文案：「{title}」排了 {planned_cnt} 次，{missed_cnt} 次没做成。
动作：拆小 | 放弃 | 改成 someday | 移到明天最短空隙
```
v0.2 版本用 `done_cnt = 0` 就上榜，会把"做完了忘了记"骂成拖延——**误报一次，用户就不信这个模块了**。收紧后的代价是上榜条数变少，这是正确的取舍：**S2 宁可空着，不能冤枉事**。
unknown 太多的情况由闸门 0 拦住，提示语换成"有 3 件事你没确认，先结账"。

### 3.0.1 一次性事务默认是清单，不是时间块（连带改动）

用户描述的真实用法是"当天或前几天记一下要干什么"——**清单**，通常不带时段。但 `plan_slot` 现在要求 `start_time/end_time` 非空，与真实用法冲突，也人为制造了 unknown。

```sql
ALTER TABLE plan_slot ADD COLUMN planned_mode TEXT NOT NULL DEFAULT 'timed'; -- timed|anchor|list
ALTER TABLE plan_slot ADD COLUMN due_hint TEXT;      -- list/anchor 模式下的"今天/本周内/14点后"
-- start_time/end_time 改为可空（list 与 anchor 模式）
```

**anchor 是中间那一档**（11-24 用户口径）：「下午两点开会」知道钟点、不知道几点散。它比 `list` 多一条排他占用证据（14:00 那格别想再排别的），比 `timed` 少一个假结束时间。分析侧的后果：

| 能力 | timed | anchor | list |
|---|---|---|---|
| 排他占用证据（时段被占满 → 没做） | ✅ | ⚪ 只占起点，不占区间 | ❌ 无时段 |
| S4 估时偏差 | ✅ | ❌ `planned_min=0` → 落 `est_missing`，没有基准就没有比值 | ⚪ 只有 `estimate_min` 时可用 |
| 计划即提醒（到点提示开始） | ✅ | ✅ 到 `start_time` 就催 | ❌ 退化为日终追问 |
| 空隙计算 / 超载告警 | ✅ | ⚪ 不算进轴，不吃空隙 | ⚪ 只算时长不算位置 |
| 再排 / 后继 / 过 due 三种证据 | ✅ | ✅ | ✅ |

`anchor` 的实际时长**只来自散场后新写的那条 `log_entry`**（标题相似认领到这一格），系统绝不回填 `plan_slot.end_time`——回填就是把"事后知道的事实"塞进"事先的意图"，第二天的 `adherence` 分母会跟着变成用户自己没做过的承诺。所以 anchor 在 S0 时间段总览里同样不计入分母。

**代价必须写清，不能假装无损**：`list` 模式下

| 能力 | timed | list |
|---|---|---|
| 排他占用证据（时段被占满 → 没做） | ✅ | ❌ 无时段 |
| S4 估时偏差 | ✅ | ⚪ 只有 `estimate_min` 时可用（清单也可填估时） |
| 计划即提醒（到点提示开始） | ✅ | ❌ 退化为日终追问 |
| 空隙计算 / 超载告警 | ✅ | ⚪ 只算时长不算位置 |
| 再排 / 后继 / 过 due 三种证据 | ✅ | ✅ |

→ **建议默认 `list`**（贴合真实用法、录入成本接近零），但 UI 明确告诉用户："想让系统分析你的估时准不准、该把事排在几点，就顺手拖到时间轴上。" **分析深度是用录入成本换来的，这个交换要摆在台面上做，而不是由产品偷偷规定。**

### S3 能顺利完成（正面清单，判据必须严格否则显得假）
```
判据：done_cnt >= 2 AND 首次计划后 1 个窗口内完成
      AND actual_min <= planned_min * 1.2   （没大幅超时）
      AND shift_cnt = 0                      （没推过）
排序：done_cnt 降序，取 1-3 条；空则整块不显示（宁缺毋滥）
文案：「{title}」{done_cnt} 次都按时做完了，最少拖泥带水。
动作：设为可复制节律（转成周期日常）| 用它校准同类估时
```

### S1 短板方面
```
按 aspect 聚合：adherence_aspect = done_min / planned_min, missed_min
判据：n_aspect >= 5 且 adherence_aspect 最低 且 与整体差 >= 12pp 且 adherence_aspect < 0.6
输出：最差 1 个 + 次差 1 个（只 2 个，多了没人看）
文案：{aspect} 这块你只做成了 {pct}%，比整体低 {gap} 个百分点。
动作：该方面本周计划上限降 30% | 看这类任务的清单
注意：aspect 来自 L-1 归一（§4），未归一条目不参与，且必须在 UI 标"其中 4 条没认出来"
```

### S4 估时偏差
```
ratio = median(actual_min / planned_min) per (aspect 或 task)，n >= 5
判据：ratio >= 1.3 → 低估；ratio <= 0.75 → 高估
文案：你说 40 分钟的事，平均做了 {ratio×40} 分钟。
动作：未开始的计划统一乘 {ratio 取 0.1 精度}
```

### S5 断记预警
```
判据：log_cnt 的 3 日移动均线连续 2 日下降 AND 覆盖率(有 log 的天数/窗口天数) <= 0.5
动作（对用户不可见）：暂停所有非 S5 提醒，关闭 Web Push，只留一键计时；连续 2 日恢复则自动回归
文案：（不指责）今天还没记，要不要只记一件事就睡。
```

### D2 特定时段必崩（P1，需要 aspect + 时段双维）
```
交叉表 周几 × 2h时段 × aspect 的 missed_cnt；单格 n>=3 且占该 aspect 遗漏 >= 40%
文案：周三下午 2-4 点的计划，{pct}% 都没做成。
动作：这个时段的计划自动后移/清空建议
```

---

## 4. 知识库与归一层（用户点名的重点：「重要的是合理的知识库」）

### 4.1 归一输出：封闭枚举，字段极少

```json
{"text_fp":"a91f","aspect":"study/math","verb_class":"produce","time_hint":"none",
 "entity":"考研数学","is_vague":true,"confidence":0.82,"src":"model"}
```

- `aspect` 是**受控词表**（类目树，深度 ≤2），不是自由文本。
- **模型只能在给定枚举里选，不许造词**；选不出就返回 `"??"`。这一条同时管住成本、发散和长期可比性——一旦让模型自造类目，两周后你的"方面"会有 47 种，聚合分析当场作废。
- 归一结果挂在 `text_fp`（归一化后的文本指纹）上，**同一句话全局只归一次**。
  `normalize(text)` = 去空白标点 + 繁转简 + 全半角 + 数字与单位归一 + 小写。
- 归一结果可被用户改（改一次，该 `text_fp` 永久置 `src='manual'`，模型不再覆盖）。

### 4.2 三级判定，成本递增

```
① 本地词典命中（lexicon.norm_term）        → 0 token，覆盖绝大多数（人会重复说同样的事）
② 规则命中（动词表 + 数字/时长正则 + 历史 entity 前缀）→ 0 token
③ 批量送模型（每晚闲时，队列 20 条/次，温度 0，JSON mode）→ 结果写回 lexicon
④ 模型也认不出 → aspect 留空，报告页按标题列进榜（原「收集箱待归类角标」随那一页删除，11-24），用户点一下即永久教会它
```

**④ 是这个设计里最便宜也最有用的一环**：用户手工归类一次 = 词典多一条 = 全系统永久复用。知识库越用越准，模型调用越用越少——**成本曲线天然递减**，而不是随数据量线性上涨。

### 4.3 类目树（`category_tree`）默认值

顶层 6 个稳定方面：`study 学习/工作`、`life 生活`、`health 健康`、`social 社交`、`admin 杂务`、`other 未知`。
子层由**场景模板**注入：校园模板加 `study/math`、`study/english`… ；轮班模板加 `work/shift-a`… ；用户可增删。
S1 短板分析默认在**顶层 6 类**上做（样本厚、结论稳），子层只在样本够时降级展示。

### 4.4 知识库怎么构建（五条通道，按成本从低到高）

**先说结论：知识库不是"建"出来的，是"长"出来的——但顶层必须一开始钉死。** 结构 = ①**固定的 6 个顶层 aspect**（永不让模型动）＋ ②**可增长的词↔方面映射**＋ ③**entity 及其别名**。前者保证跨期可比，后两者保证覆盖面随使用扩大。

| 通道 | 来源 | token 成本 | 置信 | 说明 |
|---|---|---|---|---|
| **K1 人工种子** | 通用 6 类 + 每类 20-40 个高频动词/名词，约 150 条 | 0 | 最高 | 一次性写死，覆盖第一周 60% 输入。这是唯一"提前建"的部分 |
| **K2 场景模板自带** | preset 内置：校园→科目名/作业/实验/考试；轮班→班次；自由职业→客户名 | 0 | 高 | 换模板即换词表，不进核心（PRD §1.5 越界判据） |
| **K3 外部导入顺带产出** | ICS/教务 JSON 的 `SUMMARY`、`CATEGORIES` 字段直接生成 entity + aspect | 0 | 高 | 导入一次课表 = 白送 12 条高质量词条 |
| **K4 用户行为回流** | 手工归类、纠错、"说错了"、合并别名 → `lexicon.src='manual', confirmed=1` | 0 | **不可覆盖** | 一次教永久会；模型永不覆盖 confirmed 词条 |
| **K5 共现自学习** | 统计 `entity 与 aspect` 共现，占比 ≥0.85 且 n ≥ 5 → 自动晋升 `lexicon.src='cooccur', confirmed=0` | 0 | 中 | **最划算的一条**：纯 SQL，不用模型，越用越准；用户改一次即转 K4 |
| **K6 模型兜底** | 以上全不命中才批量送模型，输出枚举码，`"??"` 转人工 | 有 | 低 | 只负责"把没见过的词变成 K4/K5 的种子"，不是长期依赖 |

**关键设计：K6 是冷启动用的，不是运行时的。** 系统健康的标志是 **K6 调用量随时间下降**——如果三个月后还在大量走模型，说明 K4/K5 通道堵了（用户懒得归类，或共现阈值太严）。所以 `lexicon_hit_rate` 和 `model_fallback_rate` 必须进报告页（§9），**知识库质量本身就是一个被分析的指标**。

### 4.5 治理：知识库会腐烂，规则要提前写

1. **aspect id 不可变，label 可改**。用户把 `study` 改名"学业"不影响历史聚合；**合并类目**必须写 `aspect_merge(from_id,to_id)` 且历史聚合按 to_id 重算——否则改名一次，S1 的时间序列断一次。
2. **冲突不投票**：同一 `norm_term` 被两个来源指向不同 aspect → 进 `lexicon_conflict`，UI 让用户选一次。**不做"多数投票"**，因为词典大小会操纵投票结果。
3. **别名归并**：`entity_alias(name→entity_id)`，"高数/高等数学/Math101" 必须收敛到同一 entity，否则 S2/S3 的"同一件事排了 3 次"会被拆成 3 件各 1 次，**最核心的判据直接失效**。这条优先级高于一切词表扩充。
4. **瘦身**：`hits=0 且 90 天未命中` 的词条降权（不删，用户可能只是换学期）；`confirmed=1` 永不降权。
5. **版本**：`kb_version` 记在 `metric_aspect` 每行上。**跨 kb 版本的窗口不做同比比较**（词表换了 30%，"学习类占比下降"就毫无意义），UI 上写"对比基线已重置"。
6. **规模上限**：顶层 aspect 固定 6；子层**按「通用层 ＋ 当前生效模板注入层」合计每父 ≤12**（11-24 改口径，`docs/kb/README.md` §5 已按此实现：按全库静态计的话 study 加完 exam/lab/wait 就满了，office 的「公务出差」会被无缘无故挡掉——真机一次只启用一个人群/模板）；"当前生效模板"读 **`setting.active_template`**——11-24 把 `active_preset` 这个键删了（原话"不应该定义人群"），子层可见性只剩这一个来源，见 PRD §3.3 注释；lexicon ≤5000 条（超了说明缺归并、不是缺词）。**词典无限增长是失败信号，不是成功标志。**
7. **质量指标**（写进设置页）：词典命中率 ≥85%（一年后）、未归类时长占比 ≤10%、每周人工归类次数应单调下降、`"??"` 队列长度。

---

## 5. 去重与缓存：不重复分析、不重复烧 token

四个指纹，各管一层：

```
text_fp = hash(normalize(text))                              → 归类复用（L-1）
fp_l0   = hash(window + max(updated_at) + schema_version)     → 指标复用（L0）
fp_l1   = hash(rule_id + scope + 量化后的指标桶 + evidence_id_set + rule_ver) → 结论复用（L1）
fp_l2   = hash(候选集 fp_l1 列表 + prompt_ver + model_id)      → 文案复用（L2）
```

- **量化分桶**是防漏主阀门：比值取 0.05、时长取 5min、占比取 5pp 再进 hash。补记 3 分钟不会让文案重写。
- `insight` 表 `UNIQUE(rule_id, scope, window_start, fp_l1)` —— 同结论第二次触发撞约束，**代码路径上不存在重复消耗**。
- 历史洞察是**库里的行**，不是模型的实时输出：翻历史/换设备/刷新只读缓存，0 调用。
- 失效只有三种：规则阈值改了、prompt/模型版本改了、verdict 或证据集实质变了。用户点"重新分析"必须二次确认（花额度）。
- 增量：日结只处理昨天且 `diff_report.confirmed_at` 非空；周/月/年只重算跨界的尾部；`analysis_state(scope, analyzed_through, last_fp)` 记进度。

---

## 6. 成本模型（DeepSeek flash，锚定全年 < ¥1）

官方现价（元 / 百万 tokens，2026-11 核对）：

| 计费项 | 闲时 | 高峰 |
|---|---|---|
| 输入·缓存命中 | 0.02 | 0.04 |
| 输入·缓存未命中 | 1.0 | 2.0 |
| 输出 | 4.0 | 8.0 |

**首发设计（每晚闲时批 20 条，输出只给枚举码）**

假设：日均 12 条新文本，全部需归一（悲观，实际词典命中后远低于此）→ 219 次调用/年。
每次：命中前缀 400 + 未命中可变 500 输入；输出 20 条 × 8 码 ≈ 160。

```
命中输入 219×400  = 0.088M × 0.02 = ¥0.002
未命中输入 219×500 = 0.110M × 1.0  = ¥0.110
输出 219×160      = 0.035M × 4.0  = ¥0.140
                          全年 ≈ ¥0.25（闲时批量）
```

**反例（为什么不能随手写）**：逐条调用、输出写全类目名、高峰时段跑 → 4380 次 ×(500 in + 60 out)：

```
未命中输入 4380×500 = 2.19M × 2.0(高峰) = ¥4.38
输出 4380×60        = 0.263M × 8.0(高峰) = ¥2.10
                          全年 ≈ ¥6.5（超预算 6 倍+）
```

→ **结论：成本由 4 个工程决策决定，与选哪个模型关系不大。**
① 批大小（20 条/次）② 输出是否枚举码 ③ 是否闲时跑 ④ 前缀是否稳定到能命中缓存。
写进代码的对应约束：`batch=20`、`max_tokens=300`、`cron 闲时窗口`、`system prompt 固定不改（改了缓存作废）`。

**熔断**：`budget_ledger` 累计成本 ≥ ¥0.8/年 → 停 L-1 模型路径，新文本全走本地词典 + 人工归类角标。**产品功能不崩**，只是 S1（按方面分析）因缺 aspect 而显示"这块还认不出来"。价格常量放 `pricing_config` 表，调价不改代码。

可选增强（不进首发）：视觉模型解析教务/课表截图，约 ¥0.02/张。

---

## 7. 表结构（补 PRD §3.3）

```sql
-- task 补两类字段（v0.1 缺失，aspect 分析必须有）
ALTER TABLE task ADD COLUMN aspect TEXT;        -- 'study/math'，来自 L-1，NULL=未归类
ALTER TABLE task ADD COLUMN verb_class TEXT;    -- produce|study|admin|communicate|other
ALTER TABLE task ADD COLUMN text_fp TEXT;
CREATE INDEX idx_task_aspect ON task(aspect, state);

-- 受控词表：方面树（校园等子层由场景模板注入）
CREATE TABLE aspect (
  id TEXT PRIMARY KEY,      -- 'study' | 'study/math'
  parent_id TEXT,
  label TEXT NOT NULL,
  preset_id TEXT,           -- NULL=通用顶层
  sort INTEGER DEFAULT 0
);

-- ★ 知识库：词 → 方面。归一复用与成本递减的落点
CREATE TABLE lexicon (
  norm_term TEXT PRIMARY KEY,      -- normalize 后的词/短语
  display   TEXT NOT NULL,
  aspect    TEXT,                  -- 归属，NULL=模型也认不出
  verb_class TEXT,
  entity    TEXT,                  -- 规范化事务名，用于跨条同物聚合
  src       TEXT NOT NULL,         -- preset|manual|model|imported
  hits      INTEGER NOT NULL DEFAULT 0,   -- 命中次数，用于词典瘦身
  confirmed INTEGER NOT NULL DEFAULT 0,   -- 1=用户确认，模型永不覆盖
  updated_at TEXT NOT NULL
);

-- 每条自由文本一次归一记录（text_fp 唯一 = 只归一次）
CREATE TABLE classify (
  text_fp TEXT PRIMARY KEY,
  raw_sample TEXT NOT NULL,
  aspect TEXT, verb_class TEXT, entity TEXT, is_vague INTEGER,
  confidence REAL, src TEXT NOT NULL,   -- dict|rule|model|manual
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  batch_id TEXT, created_at TEXT NOT NULL
);

-- L0 指标物化：四个节律各一张同构表（month/year 只存聚合，不存明细）
CREATE TABLE metric_bucket (
  scope TEXT NOT NULL,          -- day|week|month|year
  bucket_start TEXT NOT NULL,
  planned_min INTEGER, done_min INTEGER, missed_min INTEGER, baseline_min INTEGER,
  unknown_min INTEGER,          -- ★ 沉默的量：既非做成也非没做
  excluded_min INTEGER DEFAULT 0, excluded_cnt INTEGER DEFAULT 0,  -- ★ 用户裁定"不算"，已从 planned_min 分母扣除
  unplanned_min INTEGER, adherence REAL, ratio_median REAL,
  planned_cnt INTEGER, done_cnt INTEGER, missed_cnt INTEGER, unknown_cnt INTEGER,
  shift_max INTEGER, log_cnt INTEGER,
  record_trust REAL,            -- ★ (done+inferred)/planned，闸门 0 的依据
  coverage REAL,                -- 有记录天数/窗口天数
  kb_version INTEGER,           -- 词表版本，跨版本不做同比
  fp_l0 TEXT NOT NULL, computed_at TEXT NOT NULL,
  PRIMARY KEY (scope, bucket_start)
);
-- 按方面的切片（S1 用）
CREATE TABLE metric_aspect (
  scope TEXT NOT NULL, bucket_start TEXT NOT NULL, aspect TEXT NOT NULL,
  planned_min INTEGER, done_min INTEGER, missed_min INTEGER, adherence REAL,
  n INTEGER, unclassified_min INTEGER DEFAULT 0,   -- 没认出来的量，必须可见
  fp_l0 TEXT NOT NULL,
  PRIMARY KEY (scope, bucket_start, aspect)
);

-- detector 登记（首发只 enable 6 条，实验池 enabled=0）
CREATE TABLE detector (
  id TEXT PRIMARY KEY,            -- 'S0','S2','S3','S1','S4','S5','D2'
  enabled INTEGER NOT NULL DEFAULT 0,
  params_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  silenced_until TEXT
);

-- 结论 + 文案 + 成本（UNIQUE 约束即"不重复分析"的物理保证）
CREATE TABLE insight (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL, scope TEXT NOT NULL,
  window_start TEXT NOT NULL, window_end TEXT NOT NULL,
  fp_l1 TEXT NOT NULL, fp_l2 TEXT,
  verdict TEXT NOT NULL, severity TEXT NOT NULL,
  metrics_json TEXT NOT NULL, evidence_json TEXT NOT NULL,  -- 只存 id
  headline TEXT NOT NULL,        -- ≤25 字，闸门 6 在此校验
  action_id TEXT NOT NULL,       -- 必须在动作白名单
  narrative TEXT, narrative_src TEXT NOT NULL DEFAULT 'template',
  model_id TEXT, prompt_version INTEGER,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, delivered_at TEXT, ack TEXT,
  UNIQUE(rule_id, scope, window_start, fp_l1)
);

-- 成本账本（熔断依据 + 报告页可展示）
CREATE TABLE budget_ledger (
  ym TEXT NOT NULL, kind TEXT NOT NULL,   -- classify|narrate|vision
  calls INTEGER NOT NULL, tokens_in INTEGER NOT NULL,
  tokens_out INTEGER NOT NULL, cached_in INTEGER NOT NULL,
  cost_yuan REAL NOT NULL, charged_at TEXT NOT NULL,
  PRIMARY KEY (ym, kind)
);
CREATE TABLE pricing_config (key TEXT PRIMARY KEY, value REAL NOT NULL, updated_at TEXT);
CREATE TABLE analysis_state (scope TEXT PRIMARY KEY, analyzed_through TEXT, last_fp TEXT, updated_at TEXT);

-- 结局推断表见 §3.0：outcome(plan_slot_id 主键)、outcome_prior
-- entity 与别名：S2/S3 的"同一件事排了 3 次"完全依赖这里收敛
CREATE TABLE entity (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aspect TEXT,
  preset_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE entity_alias (
  alias_norm TEXT PRIMARY KEY,   -- normalize 后
  entity_id TEXT NOT NULL REFERENCES entity(id),
  src TEXT NOT NULL              -- manual|model|cooccur|imported
);
-- 别名冲突不投票，挂起等用户裁决（§4.5 规则 2）
CREATE TABLE lexicon_conflict (
  norm_term TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL,
  seen_cnt INTEGER NOT NULL DEFAULT 1, resolved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (norm_term, a, b)
);
-- aspect 改名/合并：id 不可变，label 可变，合并写映射并全量重算（§4.5 规则 1）
CREATE TABLE aspect_merge (from_id TEXT NOT NULL, to_id TEXT NOT NULL, merged_at TEXT NOT NULL, PRIMARY KEY (from_id, to_id));
```

**闸门 6 的代码化**：`headline` 超长、命中术语黑名单、或 `action_id` 不在白名单 → **拒绝入库**，并让 CI 用固定样本跑一遍全部 detector 的 headline。这条约束比任何提示词都可靠。

---

## 8. LLM 契约

### 8.1 归一（主要用途）

输入（前缀恒定以吃缓存；每批 20 条）：

```json
{"aspects":["study","study/math","study/english","life","health","social","admin","other"],
 "verbs":["produce","study","admin","communicate","other"],
 "items":[{"i":1,"t":"高数作业第三章"}, {"i":2,"t":"给导师回消息"}, {"i":3,"t":"搞定副业"}]}
```

输出（**只有枚举下标与码，无自然语言**）：

```json
{"r":[[1,0,0,"高数作业",0],[2,6,3,"导师",0],[3,"?","?","?",1]]}
```

校验器：`aspect`/`verb` 必须在传入枚举内；`"??"` 合法（转人工）；条数不等于输入条数即整批丢弃；**输出里出现自然语言解释即丢弃**。

Prompt 骨架：

```
你是分类器，不是助手。只输出 JSON，不解释、不建议、不输出枚举外的值。
拿不准就输出 "??"。宁可 "??" 也不许猜。
```

### 8.2 叙述（可选增强，默认关闭）

沿用 v0.1 §7：输入只送已判定候选的结构化 JSON（≤600 tokens），输出 `{headline, lines}`；校验器要求**每个数字都能在输入里找到**、无因果/人格词（黑名单：因为、所以你就是、说明你是个、效率低、不自律、拖延症）、`headline ≤ 25 字`。未通过 → 回落模板（模板永远够用，因为结论文案就是几个槽位）。

---

## 9. 反馈闭环

- 每张提醒卡三个按钮：**有用 / 别再提 / 说错了**。
- 同规则 `dismissed ≥ 3` → `silenced_until=+90d` 且阈值收紧一档（`version+1`）。
- `wrong` → 展开证据让用户指哪条不对；若错因是归类错，直接改 `lexicon`（一次纠错永久生效）。
- 设置页公开全部 detector 与阈值、当前词典命中率先导数、本季度花费。**分析器透明可关**是这个产品的立场，也是成本控制仪表盘。

---

## 10. 呈现与节律（日/周/月/年）

| 节律 | 窗口 | 跑什么 | 出现形态 |
|---|---|---|---|
| 日 | 昨天 | §3.0 结局推断 + S0 简版 + S5 + S2 单条 | 21:30 提醒卡（复用 PRD §4.6 reminder 通道，`kind='insight'`，同 `reminder_fire` 幂等） |
| 周 | 周一~周日 | S0 完整 + S1 + S2 + S3 + S4 + D2 | 周日 20:00 一张卡 + 报告页"下周只改一件事"单选 |
| 月 | 自然月 | S0/S1/S2/S3 月粒度（只读 metric_bucket，无新判定） | 报告页段落，不弹提醒（避免打扰） |
| 年 | 自然年 + 可选锚点日（入学/入职周年） | 年度回顾：最大遗漏、最稳的事、估时能力变化 | 仅在数据跨 ≥2 季度时生成，否则显示"今年还没开始记" |

**数据不足即沉默**：周需 ≥3 天有记录；月需 ≥14 天；年需 ≥90 天。冷启动文案："再记 3 天，我才敢说话。"

### 10.1 追问预算（治"忘记记录"的正道，也是 unknown 的生产线）

问得越多，数据越脏——用户被问烦就开始乱点。所以**追问本身要设预算**：

| 时机 | 问什么 | 上限 |
|---|---|---|
| 日终 21:30 | 当天 unknown 中「计划时长 × 是否过 due」最高的几条 | **≤3 条**，其余静默转 unknown |
| T+7 回捞 | 上周仍 unknown、且同 entity 后来有动静的 | ≤2 条（此时记忆已冷却，只问有价值的） |
| 周结 | 不追问，只汇总"本周有 5 件没确认" | 0 |
| 月/年 | 永不追问 | 0 |

三个按钮固定：**「做了」／「没做」／「不计入」**，点"做了"允许顺手补一段时长。第三个按钮写 `outcome.state='excluded'`，把该时段从 `planned_min` 分母里扣掉（见 §3.0 硬约束 2、`design.md` §3）——**没有它，"这 40 分钟我在处理没人计划的设备故障"这类事实无处可落**，只能被强塞进"超时"或"遗漏"，两者都是假结论。不提供"跳过"。
每次回答写两样东西：`outcome.decided_by='user'`（覆盖推断）**＋** `outcome_prior.forget_rate`（校准个人先验）。**用得越久，系统越知道"这个人是真没做，还是又忘了记"**——这是 unknown 机制唯一长期划算的理由，否则它只是个遮羞布。

---

## 11. 分期

| 期 | 内容 | 模型 | 预期年成本 |
|---|---|---|---|
| **P0** | §3.0 结局推断 + `metric_bucket` + S0/S2/S3/S5 + 模板文案 + `insight` 唯一去重 + 日终追问 ≤3 + aspect 人工归类 | **不调用** | ¥0 |
| **P1** | `lexicon`/`classify`/`entity_alias` + L-1 三级归一（词典→规则→批量模型）+ S1/S4 + 提醒卡投递 + `budget_ledger` 与 ¥0.8 熔断 | 归一 | ≈ ¥0.25 |
| **P2** | K5 共现自学习 + D2 时段交叉 + 月/年 + E 组趋势 + 反馈调阈值 + 命中率与花费可视化 + 可选 L2 叙述 | 归一（+少量叙述） | < ¥0.6 |

P0 就能完整演示"周期性分析"（§3.0 + S0/S2/S3 全是纯 SQL + 模板），**模型只是让 aspect 维度不用人手点**。这条决定了砍预算时的安全顺序。
**§3.0 排 P0 第一位**：它比任何 detector 都基础——结局态算错，S1/S2/S4 全部建在沙子上。

---

## 12. 决策记录

**已确认（2026-11-23，用户）**

1. 分析集合：只要直白可信、外行看得懂的——**哪些方面不足 / 什么老完不成 / 什么能顺利完成 / 某时间段总体完成得怎样**；目的是**提醒人**。→ §1.2 的 S0-S5 + 闸门 6。
2. 节律：**日、周、月、年**四档。→ §10。
3. 模型预算：**按文本模糊度决定是否调用**（难归类才调），核心资产是**知识库**，实际检查字段很少；**年成本 < ¥1（DeepSeek flash）**。→ §4、§6 + `budget_ledger` 熔断。
4. N1-N4 全部照建议采纳：**顶层 6 类固定 + 模板注入子层**；**双轴 aspect/entity**；**年度回顾做逻辑 + 种子数据造 10 个月历史**；**S3 上榜门槛 ≥2 次**。
5. ⭐ **一次性事务的沉默必须消歧**（用户提出）：做完忘了记 vs 压根没做，在库里同形。→ 新增 §3.0 `infer_outcome` 五态、闸门 0（`record_trust`）、§10.1 追问预算。S2 判据据此收紧（`missed_cnt ≥ 2 且 unknown ≤ 1`）。

**仍待确认**

| # | 问题 | 我的建议 |
|---|---|---|
| N5 | `done_inferred`（推定完成）要不要计入 S0 的完成率分子？ | **不计入** `adherence`，只计入 `record_trust`。用猜测美化完成率，等于亲手废掉这个产品的全部可信度 |
| N6 | 日终追问 ≤3 条，会不会让 unknown 堆积、`record_trust` 长期不达标？ | 先按 3 条实现；若连续 2 周 `record_trust<0.6`，改为"周结时一次性列 8 条批量点选"，而不是提高每日上限 |
| N7 ⭐ | **一次性事务要不要强制排时段？** 用户描述是"当天或前几天记一下要干什么"——那是**清单**，不是时间块。现在 `plan_slot` 要求 `start_time/end_time` 非空，与真实用法冲突 | `plan_slot` 加 `planned_mode ∈ timed｜list`，`start/end` 可空。**代价要说清**：`list` 模式下"排他占用"信号和 S4 估时偏差都不可用，只剩"再排/后继/过 due"三种证据 → 结局推断更弱，unknown 更多。建议：清单模式默认，用户想估时准确率分析时才转时间块 |
| N8 | `forget_rate`（你有多常忘记记录）要不要在 UI 显示？ | 显示，但措辞中性："你有 34% 的事记不清做没做，日终花 20 秒结账会好很多"。**不能说"你经常忘事"** |
