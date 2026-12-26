// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAndroidProject } from "../../scripts/prepare-android.mjs";

const fixtures: string[] = [];
afterEach(() => fixtures.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function createAndroidFixture(
  packageLine = "package com.starrail.autotools",
  withLegacyBackground = true,
) {
  const rootDir = mkdtempSync(join(tmpdir(), "starrail-android-prep-"));
  fixtures.push(rootDir);
  const resDir = join(rootDir, "src-tauri/gen/android/app/src/main/res");
  const javaDir = join(rootDir, "src-tauri/gen/android/app/src/main/java/com/starrail/autotools");
  mkdirSync(join(resDir, "drawable"), { recursive: true });
  mkdirSync(join(resDir, "mipmap-hdpi"), { recursive: true });
  mkdirSync(javaDir, { recursive: true });

  if (withLegacyBackground) {
    writeFileSync(join(resDir, "drawable/ic_launcher_background.xml"), "<vector />");
  }
  const mainActivityPath = join(javaDir, "MainActivity.kt");
  writeFileSync(
    mainActivityPath,
    `${packageLine}\n\nimport android.os.Bundle\nimport androidx.activity.enableEdgeToEdge\n\nclass MainActivity : TauriActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    enableEdgeToEdge()\n    super.onCreate(savedInstanceState)\n  }\n}\n`,
  );

  const mockRunTauriIcon = (_source: string, outputDir: string) => {
    const outAndroid = join(outputDir, "android");
    mkdirSync(join(outAndroid, "mipmap-hdpi"), { recursive: true });
    mkdirSync(join(outAndroid, "mipmap-anydpi-v26"), { recursive: true });
    mkdirSync(join(outAndroid, "values"), { recursive: true });
    writeFileSync(join(outAndroid, "mipmap-hdpi/ic_launcher.png"), "launcher-png");
    writeFileSync(join(outAndroid, "mipmap-hdpi/ic_launcher_round.png"), "round-png");
    writeFileSync(join(outAndroid, "mipmap-hdpi/ic_launcher_foreground.png"), "fg-png");
    writeFileSync(
      join(outAndroid, "mipmap-anydpi-v26/ic_launcher.xml"),
      "<adaptive-icon><foreground /></adaptive-icon>",
    );
    writeFileSync(
      join(outAndroid, "values/ic_launcher_background.xml"),
      "<resources><color name='ic_launcher_background'>#fff</color></resources>",
    );
  };

  return { rootDir, resDir, mainActivityPath, mockRunTauriIcon };
}

describe("prepare-android script", () => {
  it("fails with a clear error when the generated Android project is missing", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "starrail-android-missing-"));
    fixtures.push(rootDir);
    expect(() => prepareAndroidProject({ rootDir })).toThrow("android init");
  });

  it("replaces icons, syncs round adaptive icon, removes legacy background, and patches MainActivity.kt", () => {
    const { rootDir, resDir, mainActivityPath, mockRunTauriIcon } = createAndroidFixture();

    prepareAndroidProject({ rootDir, runTauriIcon: mockRunTauriIcon });

    expect(readFileSync(join(resDir, "mipmap-hdpi/ic_launcher.png"), "utf8")).toBe("launcher-png");
    expect(readFileSync(join(resDir, "mipmap-anydpi-v26/ic_launcher_round.xml"), "utf8")).toBe(
      "<adaptive-icon><foreground /></adaptive-icon>",
    );
    expect(existsSync(join(resDir, "drawable/ic_launcher_background.xml"))).toBe(false);

    const kt = readFileSync(mainActivityPath, "utf8");
    expect(kt.startsWith("package com.starrail.autotools\n")).toBe(true);
    expect(kt).toContain("SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)");
    expect(kt).toContain("WindowInsetsCompat.Type.displayCutout()");
    expect(kt).toContain("WindowInsetsCompat.Type.ime()");
    expect(kt).toContain("WindowInsetsCompat.CONSUMED");
    expect(kt).toContain("ViewCompat.requestApplyInsets(content)");

    // Running again is idempotent.
    prepareAndroidProject({ rootDir, runTauriIcon: mockRunTauriIcon });
    expect(readFileSync(mainActivityPath, "utf8")).toBe(kt);
  });

  it("preserves custom package declarations when patching MainActivity.kt", () => {
    const { rootDir, mainActivityPath, mockRunTauriIcon } = createAndroidFixture(
      "package com.example.custom",
      false,
    );

    prepareAndroidProject({ rootDir, runTauriIcon: mockRunTauriIcon });

    const kt = readFileSync(mainActivityPath, "utf8");
    expect(kt.startsWith("package com.example.custom\n")).toBe(true);
  });
});
