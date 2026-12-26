// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readText = (relativePath: string) =>
  readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");

describe("android packaging configuration contracts", () => {
  it("switches russh to ring and isolates desktop-only plugins from mobile builds", () => {
    const cargoToml = readText("src-tauri/Cargo.toml");
    expect(cargoToml).toMatch(
      /russh\s*=\s*\{\s*version\s*=\s*"0\.54",\s*default-features\s*=\s*false,\s*features\s*=\s*\["flate2",\s*"ring",\s*"rsa"\]\s*\}/,
    );

    const [commonSection, desktopTargetSection] = cargoToml.split(
      '[target.\'cfg(not(any(target_os = "ios", target_os = "android")))\'.dependencies]',
    );
    expect(desktopTargetSection).toBeDefined();
    expect(commonSection).not.toContain("tauri-plugin-updater");
    expect(commonSection).not.toContain("tauri-plugin-opener");

    const desktopDepsBlock = desktopTargetSection!.split("\n[target.")[0]!;
    expect(desktopDepsBlock).toContain('tauri-plugin-updater = "2.11.0"');
    expect(desktopDepsBlock).toContain('tauri-plugin-opener = "2"');
  });

  it("separates desktop and mobile Tauri capabilities", () => {
    const desktopCap = JSON.parse(readText("src-tauri/capabilities/default.json"));
    expect(desktopCap.platforms).toEqual(["linux", "macOS", "windows"]);
    expect(desktopCap.permissions).toContain("updater:default");

    const mobileCap = JSON.parse(readText("src-tauri/capabilities/mobile.json"));
    expect(mobileCap.platforms).toEqual(["android", "iOS"]);
    expect(mobileCap.permissions).toEqual(["core:default"]);
  });

  it("runs prepare-android.mjs and build:mobile in tauri.android.conf.json", () => {
    const androidConf = JSON.parse(readText("src-tauri/tauri.android.conf.json"));
    expect(androidConf.build.beforeBuildCommand).toBe(
      "node scripts/prepare-android.mjs && npm run build:mobile",
    );
    expect(androidConf.build.beforeDevCommand).toBe(
      "node scripts/prepare-android.mjs && npm run dev -- --mode mobile",
    );
    expect(androidConf.bundle.android.minSdkVersion).toBe(24);
  });

  it("wires bootstrap-vendor, android build, signing, and release attachment in GitHub Actions", () => {
    const androidWorkflow = readText(".github/workflows/android-apk.yml");
    expect(androidWorkflow).toContain("bash scripts/bootstrap-vendor.sh");
    expect(androidWorkflow).toContain("--config src-tauri/tauri.android.conf.json");
    expect(androidWorkflow).toContain("bash scripts/sign-android-apk.sh");
    expect(androidWorkflow).toContain("platforms;android-36");
    expect(androidWorkflow).toContain("build-tools;36.0.0");
    expect(androidWorkflow).toContain("ndk;29.0.13846066");

    const releaseWorkflow = readText(".github/workflows/desktop-release.yml");
    expect(releaseWorkflow).toContain("uses: ./.github/workflows/android-apk.yml");
    expect(releaseWorkflow).toContain("needs: [release-windows, build-android]");
    expect(releaseWorkflow).toContain("gh release upload");
    expect(releaseWorkflow).toContain('--repo "${{ github.repository }}"');
    expect(releaseWorkflow).toContain("--clobber");
  });
});
