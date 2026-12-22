# DayDiff

DayDiff 是一个本地优先的计划与实录对账本。可以先排计划、随手记实际，晚上逐件对账，再从报告里看做成了什么、什么卡住了、接下来该怎么调整。

Android 安装包见 [最新版本](https://github.com/XRZ-GIT/DayDiff/releases/latest)。

![DayDiff v0.1.9 的今日、日常、对账、报告、设置五个主页面](docs/preview.png)

## 主要功能

- **今日** · 查看优先事项和下一项定时安排，也可切换到时间轴或流水账。已过计划时间的事项可以直接确认状态。
- **事务** · 搜索和管理待安排、等待跟进、未来安排及归档事务。随手记「有空再做」，需要时补充步骤和进展。
- **截止事项** · 记下「3 天内交报告」或「某日前提交材料」，按到期日跟进，也可以单独安排执行时间。
- **周期日常与长期约束** · 从「事务」进入，管理重复安排与需要持续记录的约束，支持日历文件导入和导出。
- **对账** · 区分做成、没做完、没做和顺延，保留实际记录并按日结账。符合条件的未完成事项会续排到次日，可撤销。
- **报告** · 按日、周、月、年查看进展、卡点和下一步。周报可展开每周生活故事。

## 运行 Web 版

需要 Node.js 22 和 npm。空账本可直接使用。如需浏览演示数据，在开发地址打开 `/#/today?demo=1`，演示数据只写入空账本。

```sh
npm ci
npm run dev
```

运行类型检查、测试、生产构建和项目检查。

```sh
npm run verify -- --full
```

生产文件生成在 `dist/`，可放到 HTTPS 静态站点作为 PWA 提供。开发地址上可用 `npm run preview` 预览生产构建。

## 构建 Android 版

需要 JDK 21、Android SDK 35 和现代 Android System WebView。设置 `JAVA_HOME` 和 `ANDROID_HOME`，或用 Android Studio 配置本机 SDK 路径。Gradle 会把 `dist/` 作为 Web 资源打包。

```sh
npm ci
npm run build
cd android
./gradlew :app:assembleDebug
```

Windows 在 `android` 目录运行 `gradlew.bat :app:assembleDebug`。生成的开发 APK 位于 `android/app/build/outputs/apk/debug/`。发布包请到仓库的 **Releases** 查看。

## 数据与模型

账本保存在当前设备的浏览器或 Android WebView 的 IndexedDB。设置页支持 JSON 快照、CSV 和日历文件。大模型按需使用，由用户配置服务并发起请求。分类与报告的基础统计可在本机完成。具体见 [大模型使用说明](docs/model-usage.md)。

## 源码导览

| 路径 | 内容 |
| --- | --- |
| `src/pages`、`src/ui`、`src/theme` | 页面、组件和界面样式 |
| `src/core`、`src/db` | 业务规则、IndexedDB 和数据处理 |
| `docs/kb`、`public/kb.json` | 本地分类词典及生成器 |
| `android` | Android 原生壳 |

欢迎通过 Issues 提交问题，或通过 Pull Requests 提交改进。提交问题时可附版本、复现步骤和移除个人内容后的截图。

项目按 [MIT License](LICENSE) 发布。依赖和构建工具的许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。
