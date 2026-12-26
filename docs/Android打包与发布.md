# Android 打包与发布

项目已补齐 Android 只读查看版的兼容性改造与 GitHub Actions 自动打包流程。无需在 Mac 或 Windows 本地安装 Android Studio / SDK / NDK，直接通过 GitHub 即可生成可安装的 APK。

## 两种打包方式

### 1. 手动触发打包（推荐日常体验）

1. 打开 GitHub 仓库的 **Actions** 页面。
2. 在左侧选择 **Build Android APK**。
3. 点击 **Run workflow**，选择目标架构：
   - `aarch64`（默认）：生成 `arm64-v8a` APK，体积更小、构建更快，覆盖绝大多数现代安卓手机。
   - `universal`：生成包含 `arm64-v8a`、`armeabi-v7a`、`x86`、`x86_64` 的通用 APK，适合老旧 32 位设备或安卓模拟器。
4. 构建完成后，在运行详情页的 **Artifacts** 中下载 `android-apk` 压缩包（含签名 APK 与 `.sha256` 校验文件，保留 30 天）。

### 2. 发版时自动附带 APK

推送 `vX.Y.Z` tag 后，[desktop-release.yml](../.github/workflows/desktop-release.yml) 会并行执行：

- `release-windows`：构建签名 Windows NSIS 安装包、自动更新清单并创建 GitHub Release。
- `build-android`：调用 [android-apk.yml](../.github/workflows/android-apk.yml) 构建 `aarch64` APK。
- `attach-android-release`：将 APK 与 `.sha256` 校验文件上传到同版本 GitHub Release。

## 签名模式说明

工作流支持两种签名模式，由是否配置固定密钥自动决定：

- **`release` 模式（正式固定签名，推荐）**：配置全部 4 个 GitHub Secrets 后启用，产出 `StarRailAutoTools_<version>_android-<abi>.apk`。后续新版本可直接覆盖安装，保留手机本地同步数据。
- **`adhoc` 模式（临时自签名兜底）**：4 个 Secrets 全部留空时自动启用，产出 `StarRailAutoTools_<version>_android-<abi>-adhoc.apk`。可直接安装体验，但每次 CI 会生成新的临时证书，**不同构建之间无法直接覆盖安装**。
- 如果 4 个 Secrets **只配置了一部分**，签名脚本会立即报错中止，防止误发临时签名包。

### 首次配置固定签名密钥（只需做一次）

在一台受控电脑上（需安装 JDK 17+ 与 OpenSSL）运行：

```bash
bash setup-android-signing.sh
```

脚本会在 `~/.tauri/starrail-android-release.jks` 生成固定密钥库，并在终端打印待填入 GitHub 仓库 `Settings → Secrets and variables → Actions` 的 4 个 Secret：

| Secret                      | 内容                                |
| --------------------------- | ----------------------------------- |
| `ANDROID_KEYSTORE_BASE64`   | Keystore 文件的 Base64 字符串       |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore 密码                       |
| `ANDROID_KEY_ALIAS`         | 密钥别名（默认 `starrail-release`） |
| `ANDROID_KEY_PASSWORD`      | 密钥密码                            |

请离线备份密钥库文件与密码，**切勿提交到仓库**。密钥丢失后，已安装旧版的手机将无法直接覆盖升级。

## 功能范围与兼容性说明

- **功能范围**：与 iOS 个人查看版一致，共用 `#[cfg(mobile)]` 入口与 `npm run build:mobile` 前端产物，支持背包/图鉴/毕业/分析浏览及 WebDAV/SFTP 只读同步；不包含游戏直读、OCR、上传或编辑能力。
- **Rust 依赖兼容**：
  - `russh` 改为 `default-features = false` 并启用 `["flate2", "ring", "rsa"]`，移除 Android NDK 交叉编译容易失败的 `aws-lc-rs` / `cmake` 依赖，与项目其他 TLS 栈统一使用 `ring`。
  - `tauri-plugin-updater` 与 `tauri-plugin-opener` 移至非移动端依赖段，并拆分 `capabilities/default.json`（桌面）与 `capabilities/mobile.json`（Android/iOS）。
- **Android 15/16 真机适配**：
  - 通过 [tauri.android.conf.json](../src-tauri/tauri.android.conf.json) 与 [prepare-android.mjs](../scripts/prepare-android.mjs) 在每次构建前自动替换全尺寸自适应图标，并修补 `MainActivity.kt`（浅色透明状态栏/导航栏图标、白底、系统栏/挖孔/软键盘 insets 适配，返回 `WindowInsetsCompat.CONSUMED` 避免与 WebView 双重叠加）。
  - 通过 [sign-android-apk.sh](../scripts/sign-android-apk.sh) 在 build-tools 35+ 上自动使用 `zipalign -P 16 -f 4` 完成 16KB 页对齐并使用 `apksigner` 签名与验签。
- **工具链版本**：CI 锁定与 `@tauri-apps/cli@2.11.4` 内嵌模板匹配的 JDK 17、Android SDK `platforms;android-36`、`build-tools;36.0.0` 与 `ndk;29.0.13846066`。
