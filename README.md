# 星穹铁道工具箱 · StarRail-Auto-Tools

[![Version](https://img.shields.io/badge/version-1.0.22-4f7fc4?style=flat-square)](https://github.com/TangerineSpecter/StarRail-Auto-Tools/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-4f7fc4?style=flat-square)](#游戏数据直读)
[![Tauri](https://img.shields.io/badge/Tauri-2-24c8d8?style=flat-square&logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![Vue](https://img.shields.io/badge/Vue-3-42b883?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![Rust](https://img.shields.io/badge/Rust-2021-000000?style=flat-square&logo=rust)](https://www.rust-lang.org/)
[![License](https://img.shields.io/badge/license-MIT-c7a453?style=flat-square)](./LICENSE)

> 为《崩坏：星穹铁道》打造的本地数据工具。集中管理游戏背包、查看图鉴、规划毕业目标，并支持本地截图 OCR。

## 功能一览

- 📡 **游戏数据直读**：Windows 下监听游戏登录流量，自动归档遗器、光锥与角色数据；不读取游戏进程内存。
- 🗃️ **本地数据管理**：使用 SQLite 保存数据，支持筛选、查看详情、批量删除、配队维护和 HSR-Scanner / Fribbels 兼容 JSON 导出。
- 🗺️ **图鉴与培养规划**：内置遗器、位面饰品、角色与光锥参考数据，支持角色毕业目标、完整站街属性门槛与六部位全局配装 Top 5。
- 🔎 **截图识别**：使用本地 PaddleOCR ONNX 模型识别截图，并提供遗器主词条扫描辅助。
- 🖥️ **跨平台开发**：macOS/Linux 可用于界面开发和图片 OCR；Windows 提供完整的游戏数据直读能力。

## 工作方式

```text
Windows Packet Monitor（UDP 23301-23302）
  → reliquary 协议解析
  → 遗器 / 光锥 / 角色完整快照与增量同步
  → SQLite 数据管理与 JSON 导出

游戏窗口采集
  → 画面变化检测
  → 背包详情区域裁剪
  → PaddleOCR ONNX（Rust）
  → 字段规则校验与去重
  → 本地数据录入
```

- Tauri 负责桌面窗口和前后端通信。
- Rust 负责网络包解析、SQLite 持久化、截图处理和 OCR 推理。
- Windows 游戏数据直读基于系统 Packet Monitor 与 `reliquary v26.0.0`（适配游戏 4.8），无需安装 Npcap。
- OCR 使用 `oar-ocr` 加载 PaddleOCR ONNX 检测/识别模型。
- YOLO 不是 OCR 的替代品；只有在固定区域裁剪不可靠时，才用于定位物品或详情面板。
- 大模型不进入逐帧主链路，只预留给低置信度结果做可选复核。

## 开发

要求：

- Node.js 22.12+
- Rust 1.95+
- Windows 10/11（游戏窗口采集的目标平台）

macOS/Linux：

```bash
chmod +x dev.sh
./dev.sh
```

Windows PowerShell：

```powershell
.\dev.ps1
```

首次在 Windows 10/11 上运行 `dev.ps1` 时，脚本会请求一次管理员授权，并通过
Windows Package Manager（winget）自动安装 nvm-windows、Node.js 22、Rust 和 Visual
Studio C++ Build Tools；随后会执行 `npm ci` 并启动应用。若电脑没有 winget，请先从
Microsoft Store 安装/更新 **App Installer**。也可以直接使用 `npm run dev:desktop`，但这
要求上述环境已经手动配置完成。

`dev.sh` 会在检测到 nvm 时自动执行 `nvm use 22`，避免 IDE 或非交互终端误用系统 Node。Windows 脚本在检测到 nvm-windows 时也会切换至 22。

已安装 iOS 开发版的模拟器可在项目目录运行 `./dev-ios.sh` 启动，具体条件和端口说明见 [iOS 个人查看版](docs/iOS个人查看版.md)。

安装到自己的 iPhone：在 Mac 上双击项目根目录的 [`build-ios.command`](./build-ios.command)，或运行 `npm run build:ios`。脚本准备构建版并打开 Xcode，选择自己的手机后按 `⌘R` 安装；详细签名和信任步骤见 [iOS 个人查看版](docs/iOS个人查看版.md#安装到自己的-iphone)。

Android APK 通过 GitHub Actions 云端自动打包，无需本地安装 Android Studio；支持在 Actions 页面手动触发构建或推送 `vX.Y.Z` tag 时随 Release 一并发布。签名密钥配置与架构说明见 [Android 打包与发布](docs/Android打包与发布.md)。

在 macOS/Linux 上可以开发界面和测试图片 OCR；游戏窗口采集计划在 Windows 上启用，目前适配器仍在开发中。

## 游戏数据直读

Windows 10/11 版本会以管理员权限启动，并自动监听星穹铁道登录流量。使用步骤：

1. 启动工具并接受 Windows UAC。
2. 等待状态显示“等待登录”。
3. 从游戏的“点击进入游戏”界面重新登录。
4. 完整数据解析成功后，遗器、光锥和角色会写入本地 SQLite 数据库。

数据录入页的“监听日志”会显示抓包启动、候选 UDP 包、游戏握手、命令解析及入库结果；状态快照中的 `logs` 最多保留 80 条，不包含原始网络包。长时间没有收到包时，检查是否已在监听就绪后从登录界面重新进入游戏；有握手却没有命令或提示密钥解析失败时，留意内置 `reliquary v26.0.0` 对应的游戏版本。可在“关于”导出包含后端监听日志的分析报告，供进一步排查。

应用不会读取游戏进程内存。数据库保存在 Tauri 应用数据目录的
`inventory.sqlite3`，只保留当前状态；本地删除的数据会在下次完整同步时恢复。
数据管理页面支持分页筛选、详情、批量删除、分类清空、本地配队维护和 HSR-Scanner/Fribbels
兼容 JSON 导出。

## 公共遗器图鉴

客户端内置遗器套装与位面饰品图鉴，供图鉴展示和毕业方案选项使用，不依赖游戏登录或本地背包。数据以 JSON 和图片随客户端发版；更新方法见 [公共数据维护文档](./docs/遗器图鉴维护.md)。

## OCR 模型

Windows 正式构建固定使用 ModelScope 官方 PP-OCRv6 small 检测/识别 ONNX 模型。首次进入安全清理时可在软件内下载，模型不会进入安装包；下载支持取消、断点续传、锁定 revision 和 SHA-256 校验，之后可离线复用。

模型保存在应用数据目录：

```text
models/pp-ocrv6-small/<revision>/
  text_detection.onnx
  text_recognition.onnx
  recognition-config.yml
  character_dict.txt
```

前端不能传入任意模型路径；普通截图 OCR 与遗器清理共用后端常驻 OCR Runtime。遗器清理模板素材的采集、命名和校准流程见 [遗器清理识别素材采集](./docs/遗器清理识别素材采集.md)。

## Windows 打包

在 Windows 10/11 上，直接双击 [`build-windows.cmd`](./build-windows.cmd)。脚本会显示菜单供选择：推荐的 NSIS 安装包 EXE、企业部署用 MSI，或同时构建两种格式。

默认生成 **NSIS 安装包 EXE**，输出目录为 `src-tauri\target\release\bundle\nsis`。这是推荐的发布形式：它会创建开始菜单/卸载入口，并按当前配置在用户缺少 WebView2 Runtime 时使用轻量下载引导程序安装该运行时。

正式 Windows 版本由 GitHub Release 分发：推送 `vX.Y.Z` tag 后会自动构建并发布安装包。首次安装请下载 Release 中的 `.exe`；后续版本会在客户端启动时自动检测并提供“立即更新”，也始终可以下载新的安装包覆盖安装。发布密钥配置和发版命令见 [Windows 发布文档](./docs/Windows发布.md)。

不建议直接分发 `target\release` 下的裸 EXE：用户仍可能缺少 WebView2，且后续应用资源和升级管理会变得零散。OCR 模型刻意不打入安装包，由软件从锁定的 ModelScope revision 下载并校验。
