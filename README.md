# DayDiff

DayDiff 是一款本地优先的计划与实录对账本。白天排事、随手记下实际做了什么，晚上逐件对账。到周末，花半分钟看看做成了什么、什么卡住了，以及下周值得改哪一件事。

**[下载 Android APK](https://github.com/XRZ-GIT/DayDiff/releases/download/v0.2.5/DayDiff-v0.2.5.apk)** · [最新版本与更新说明](https://github.com/XRZ-GIT/DayDiff/releases/latest) · [运行 Web 版](#运行-web-版)

## 界面预览

以下为 v0.2.5 的「今日」「事务」和「报告」，使用内置演示数据。

<p align="center">
  <a href="docs/screenshots/today.png"><img src="docs/screenshots/today.png" width="31%" alt="今日页的优先事项和待办队列"></a>
  <a href="docs/screenshots/tasks.png"><img src="docs/screenshots/tasks.png" width="31%" alt="事务页的搜索与状态筛选"></a>
  <a href="docs/screenshots/report.png"><img src="docs/screenshots/report.png" width="31%" alt="周报告的进展、卡点与下一步"></a>
</p>

## 怎么用

1. **先记下来。** 在「今日」点「排一件」，写个标题就能保存。像「周五前交报告」可以设截止日期。暂时没打算做的事可以放到「事务」的「有空再做」。
2. **看今天做什么。** 优先看重点事项和下一项定时安排，也可以切到时间轴或流水账。执行时可计时、补记实录，或者给长任务留一句进展。
3. **晚些时候对账。** 标记做了、没做完、没做或顺延。符合条件的未完成事项会续排到次日，可以撤销。等别人回复的事可以设为「等待中」，到约定日期再跟进。
4. **回看进展。** 按日、周、月、年查看完成情况与卡点。周报提供下一步建议，也可以展开「每周生活故事」回看已经记录的片段。

「事务」还提供搜索、状态筛选、归档，以及周期日常和长期约束入口。Android 版可在设置中开启「必须做」事项的本地通知。

## 数据与隐私

- **账本存于本机。** 无需注册账号。设置里的「数据与备份」支持导出和恢复 JSON 快照，也可导出 CSV 和 ICS。换设备时可用 JSON 快照迁移，恢复前会保留当前账本。
- **模型可选。** 分类和报告的基础统计在本机完成。配置模型服务后，可按需请求归组、步骤或报告整理建议。各入口会说明这次请求发送哪些信息。[大模型使用说明](docs/model-usage.md)

## 运行 Web 版

在仓库根目录使用 Node.js 22 和 npm。

~~~sh
npm ci
npm run dev
~~~

打开终端显示的本地地址即可使用。想体验预填内容时，可在空账本的开发地址打开 `/#/today?demo=1`。

| 命令 | 用途 |
| --- | --- |
| `npm run verify -- --full` | 类型检查、全量测试、生产构建和项目检查 |
| `npm test` | 运行测试 |
| `npm run build` | 生成 `dist/`，可部署到 HTTPS 静态站点作为 PWA 使用 |
| `npm run preview` | 在本机查看已构建的 `dist/` |

## 构建 Android 版

需要 JDK 21、Android SDK 35 和较新的 Android System WebView。设置 `JAVA_HOME` 和 `ANDROID_HOME`，也可以使用 Android Studio 配置 SDK 路径。

~~~sh
npm ci
npm run build
cd android
./gradlew :app:assembleDebug
~~~

Windows 在 `android` 目录运行 `gradlew.bat :app:assembleDebug`。Gradle 会将 `dist/` 打包，生成的开发 APK 位于 `android/app/build/outputs/apk/debug/`。

## 源码与贡献

| 路径 | 内容 |
| --- | --- |
| `src/pages`、`src/ui`、`src/theme` | 页面、组件和界面样式 |
| `src/core`、`src/db` | 业务规则、IndexedDB 和数据处理 |
| `docs/kb`、`public/kb.json` | 本地分类词典和生成器 |
| `android` | Android 原生集成 |

反馈问题时，可以附上版本、复现步骤和移除私人内容后的截图。欢迎通过 Pull Request 提交改进。[报告问题](https://github.com/XRZ-GIT/DayDiff/issues)

源码采用 MIT 许可证。依赖和构建工具的许可另行列出。[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
