# DayDiff

DayDiff 是一个计划与实录对账本。早上看看今天该做什么，晚上对一对实际做到了哪一步。账本存在本机，打开就能用。

**[下载 Android APK](https://github.com/XRZ-GIT/DayDiff/releases/download/v0.2.5/DayDiff-v0.2.5.apk)** · [运行 Web 版](#运行-web-版) · [查看更新](https://github.com/XRZ-GIT/DayDiff/releases/latest)

## 打开 DayDiff 看看

<p align="center">
  <a href="docs/screenshots/today.png"><img src="docs/screenshots/today.png" width="31%" alt="今日页的优先事项和待办队列"></a>
  <a href="docs/screenshots/tasks.png"><img src="docs/screenshots/tasks.png" width="31%" alt="事务页的搜索与状态筛选"></a>
  <a href="docs/screenshots/report.png"><img src="docs/screenshots/report.png" width="31%" alt="周报告的进展、卡点与下一步"></a>
</p>

<p align="center"><sub>从左到右依次是「今日」「事务」「报告」。点击放大。截图来自 v0.2.5 的内置演示账本。</sub></p>

## 从「周五交报告」开始

**周一，先把报告排进去。** 点「排一件」，写下「交报告」，设好周五截止，再给周二留一段写初稿的时间。

**周二，初稿写了，数据还在路上。** 晚上对账选「没做完」，再用「记进展」留一句「初稿已写，下次从两张图开始」。已投入的时间会留在账里。

**周三，发完催数据的消息。** 在事务详情设为「等待中」，跟进日选周四。周四回来时，从「待跟进」找到这份报告，接着做那两张图。

**周末，翻一眼周报。** 先看「做成了什么」「什么卡住了」和「下一步」，也可以展开「每周生活故事」，回看这周留下的几段记录。

## 平时也能这样用

| 遇到这件事 | 可以这么记 |
| --- | --- |
| 路上想起一本想看的书 | 放进「有空再做」，需要时从「事务」搜出来 |
| 想知道下午还有没有空 | 打开「今日」的时间轴，看看定时安排和已记的实录 |
| 临时帮同事查了一小时资料 | 点「记一笔」补上实际时段，结账时还能看到这段计划外的投入 |
| 每周三固定运动 | 用「周期日常」重复安排。需要持续留痕的事也可以记在「长期约束」里 |
| 出门前有一件事必须做 | 在 Android 版的「设置 → 提醒与发现」开启定时通知，可接收必须做、截止和跟进提醒 |

## 对账时该怎么选

原本打算写两页，实际只写了一页，选「没做完」，已经花掉的时间照样留在实录里。如果周二就决定改到周四，直接顺延，周四会出现新的安排。

<details>
<summary>查看对账状态和完成度规则</summary>

| 状态 | 什么时候选 |
| --- | --- |
| **做了** | 这次计划已经完成 |
| **没做完** | 有进展，还需要接着做 |
| **没做** | 这次原本该做，实际没有开始 |
| **顺延** | 把这次安排移到别的日期，当天按顺延记录 |
| **这次不算** | 例如会议临时取消，将它从完成度的计划数中扣除 |

完成度按事项件数计算。自己的计划确认比例低于 60% 时，应用会先提示核对事项，暂缓显示完成度。符合条件的未完成事项可在结账后续排到次日，也可以撤销。

凌晨补记时，默认以 04:00 为账本分界。比如凌晨 01:00 补写的实录可以归入前一天。日切时刻可在「设置 → 一天怎么算」里调整。

</details>

## 周报只读半分钟也够用

- **做成了什么** · 先看做成的事和已结账天数。点完成件数，可以查看对应记录。
- **什么卡住了** · 留意反复没做完或临近截止的事项。点「处理事项」回到原计划，或点「查看依据」核对相关记录。
- **下一步** · 有足够依据时，报告会给出一条可以尝试的调整。比如「给背单词留 45 分钟」，点进去可在保存前改时间。

展开「查看明细」，可以按目标或类别查记录。想换一个范围时，顶部可切换日、周、月、年。记录稀少时，报告会说明覆盖情况，并暂缓比较趋势。

## 数据与隐私

- **换手机** · 在旧设备打开「设置 → 数据与备份」，点「导出快照」。把 JSON 文件传给新设备，再在同一入口点「导入快照」，核对内容后确认恢复。应用会保留覆盖前的账本，模型密钥需重新填写。
- **按用途导出** · JSON 用于备份和迁移。CSV 可在表格里查看近 30 天的记录。ICS 可导入系统日历。
- **离线与模型** · Android 版的记事、对账和基础报告可在本机完成。Web 版在首次成功加载并缓存后也可离线使用。配置外部模型后，应用按对应入口说明的范围发送建议所需信息。[大模型使用说明](docs/model-usage.md)

## 运行 Web 版

在仓库根目录使用 Node.js 22 和 npm。

~~~sh
npm ci
npm run dev
~~~

打开终端显示的本地地址即可使用。在空账本访问 `/#/today?demo=1`，就能浏览截图中的演示记录。

<details>
<summary>常用开发命令</summary>

| 命令 | 用途 |
| --- | --- |
| `npm run verify -- --full` | 类型检查、全量测试、生产构建和项目检查 |
| `npm test` | 运行测试 |
| `npm run build` | 生成 `dist/`，可部署到 HTTPS 静态站点作为 PWA 使用 |
| `npm run preview` | 在本机查看已构建的 `dist/` |

</details>

<details>
<summary>从源码构建 Android 版</summary>

需要 JDK 21、Android SDK 35 和较新的 Android System WebView。设置 `JAVA_HOME` 和 `ANDROID_HOME`，也可以使用 Android Studio 配置 SDK 路径。

~~~sh
npm ci
npm run build
cd android
./gradlew :app:assembleDebug
~~~

Windows 在 `android` 目录运行 `gradlew.bat :app:assembleDebug`。Gradle 会将 `dist/` 打包，生成的开发 APK 位于 `android/app/build/outputs/apk/debug/`。

</details>

## 源码与贡献

| 路径 | 内容 |
| --- | --- |
| `src/pages`、`src/ui`、`src/theme` | 页面、组件和界面样式 |
| `src/core`、`src/db` | 业务规则、IndexedDB 和数据处理 |
| `docs/kb`、`public/kb.json` | 本地分类词典和生成器 |
| `android` | Android 原生集成 |

反馈问题时，可以附上版本、复现步骤和移除私人内容后的截图。欢迎通过 Pull Request 提交改进。[报告问题](https://github.com/XRZ-GIT/DayDiff/issues)

源码采用 MIT 许可证。依赖和构建工具的许可另行列出。[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
