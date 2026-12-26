import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

function copyDirectoryRecursive(sourceDir, targetDir) {
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, entry);
    const targetPath = join(targetDir, entry);
    const stats = statSync(sourcePath);
    if (stats.isDirectory()) {
      mkdirSync(targetPath, { recursive: true });
      copyDirectoryRecursive(sourcePath, targetPath);
    } else if (stats.isFile()) {
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(sourcePath, targetPath);
    }
  }
}

function findMainActivity(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      const found = findMainActivity(fullPath);
      if (found) return found;
    } else if (entry === "MainActivity.kt") {
      return fullPath;
    }
  }
  return null;
}

function buildMainActivityContent(packageLine) {
  return `${packageLine}

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    window.decorView.setBackgroundColor(Color.WHITE)
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
      val insets = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }
}
`;
}

export function prepareAndroidProject(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const tauriCli = options.tauriCli ?? join(rootDir, "node_modules/.bin/tauri");
  const iconSource = options.iconSource ?? join(rootDir, "src-tauri/icons/ios-icon.png");
  const runTauriIcon =
    options.runTauriIcon ??
    ((source, outputDir) => {
      execFileSync(tauriCli, ["icon", source, "--output", outputDir], { stdio: "inherit" });
    });

  const androidMainDir = join(rootDir, "src-tauri/gen/android/app/src/main");
  const resDir = join(androidMainDir, "res");
  if (!existsSync(resDir)) {
    throw new Error("请先运行 npm run tauri -- android init 生成 Android 工程。");
  }

  // 1. Rebuild Android launcher icons from the full-bleed opaque icon source.
  const temporaryIcons = mkdtempSync(join(tmpdir(), "starrail-android-icons-"));
  try {
    runTauriIcon(iconSource, temporaryIcons);
    const androidIconsDir = join(temporaryIcons, "android");
    if (!existsSync(androidIconsDir)) {
      throw new Error("tauri icon 未生成 android 图标目录。");
    }
    copyDirectoryRecursive(androidIconsDir, resDir);

    const adaptiveIconPath = join(resDir, "mipmap-anydpi-v26/ic_launcher.xml");
    const adaptiveRoundIconPath = join(resDir, "mipmap-anydpi-v26/ic_launcher_round.xml");
    if (existsSync(adaptiveIconPath)) {
      mkdirSync(join(resDir, "mipmap-anydpi-v26"), { recursive: true });
      writeFileSync(adaptiveRoundIconPath, readFileSync(adaptiveIconPath));
    }

    const legacyBackgroundPath = join(resDir, "drawable/ic_launcher_background.xml");
    if (existsSync(legacyBackgroundPath)) {
      rmSync(legacyBackgroundPath, { force: true });
    }
  } finally {
    rmSync(temporaryIcons, { recursive: true, force: true });
  }

  // 2. Patch MainActivity.kt for Android 15/16 light bars, cutout, and IME insets.
  const javaDir = join(androidMainDir, "java");
  const mainActivityPath = findMainActivity(javaDir);
  if (!mainActivityPath) {
    throw new Error(`未在 ${javaDir} 下找到 MainActivity.kt。`);
  }
  const existing = readFileSync(mainActivityPath, "utf8");
  const packageMatch = existing.match(/^package\s+[^\r\n]+/m);
  if (!packageMatch) {
    throw new Error(`未能在 ${mainActivityPath} 中找到 package 声明。`);
  }
  const nextContent = buildMainActivityContent(packageMatch[0].trim());
  if (existing !== nextContent) {
    writeFileSync(mainActivityPath, nextContent);
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  prepareAndroidProject();
}
