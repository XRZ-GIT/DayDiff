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
| 每周三固定运动 | 用「周期日常」重复安排。需要持续留痕的事也可以记在「长期约束」里 |
| 今晚来不及做完 | 对账时选「没做完」或主动顺延。符合条件的未完成事项可续排到次日，也能撤销 |
| 出门前有一件事必须做 | Android 版可在设置中开启「必须做」事项的本地通知 |

## 数据与隐私

- **换手机时，账本可以带走。** 在「设置 → 数据与备份」导出 JSON 快照，再到新设备恢复。恢复前会保留当前账本。也可导出 CSV 或 ICS。
- **模型按需使用。** 分类和报告的基础统计在本机完成。配置模型后，可以按需请求归组、步骤或报告整理建议。对应入口会说明发送范围。[大模型使用说明](docs/model-usage.md)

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
