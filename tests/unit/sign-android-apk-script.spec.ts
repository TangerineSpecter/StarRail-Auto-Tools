// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixtures: string[] = [];
afterEach(() => fixtures.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function createFixture(options?: { zipalignSupportsP?: boolean; verifyExitCode?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "starrail-android-sign-"));
  fixtures.push(dir);
  const binDir = join(dir, "bin");
  const inputDir = join(dir, "input/arm64/release");
  const outputDir = join(dir, "output");
  const logFile = join(dir, "calls.log");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(inputDir, { recursive: true });
  writeFileSync(join(inputDir, "app-arm64-release-unsigned.apk"), "fake-apk-bytes");
  writeFileSync(logFile, "");

  const zipalignHelp =
    options?.zipalignSupportsP === false
      ? "usage: zipalign -p -f 4"
      : "usage: zipalign -P <pagesize_kb>";
  writeFileSync(
    join(binDir, "zipalign"),
    `#!/usr/bin/env bash
if [ "\${1:-}" = "--help" ]; then
  echo "${zipalignHelp}"
  exit 0
fi
echo "zipalign $*" >> "${logFile}"
cp "\${@: -2:1}" "\${@: -1}"
`,
    { mode: 0o755 },
  );

  const verifyExit = options?.verifyExitCode ?? 0;
  writeFileSync(
    join(binDir, "apksigner"),
    `#!/usr/bin/env bash
echo "apksigner $*" >> "${logFile}"
if [ "\${1:-}" = "sign" ]; then
  out=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--out" ]; then out="$arg"; fi
    prev="$arg"
  done
  cp "\${@: -1}" "$out"
  exit 0
fi
if [ "\${1:-}" = "verify" ]; then
  exit ${verifyExit}
fi
`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(binDir, "keytool"),
    `#!/usr/bin/env bash
echo "keytool $*" >> "${logFile}"
ks=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-keystore" ]; then ks="$arg"; fi
  prev="$arg"
done
echo "temp-keystore" > "$ks"
`,
    { mode: 0o755 },
  );

  const run = (env: Record<string, string | undefined>) =>
    spawnSync("bash", [join(process.cwd(), "scripts/sign-android-apk.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:/usr/bin:/bin`,
        ANDROID_BUILD_TOOLS_DIR: binDir,
        APK_INPUT_DIR: join(dir, "input"),
        APK_OUTPUT_DIR: outputDir,
        APP_VERSION: "1.2.3",
        APK_TARGET: "aarch64",
        ANDROID_KEYSTORE_BASE64: "",
        ANDROID_KEYSTORE_PASSWORD: "",
        ANDROID_KEY_ALIAS: "",
        ANDROID_KEY_PASSWORD: "",
        GITHUB_OUTPUT: "",
        GITHUB_STEP_SUMMARY: "",
        ...env,
      },
    });

  return { dir, outputDir, logFile, run };
}

describe.skipIf(process.platform === "win32")("sign-android-apk script", () => {
  it("signs with release keystore secrets without exposing passwords on the command line", () => {
    const f = createFixture({ zipalignSupportsP: true });
    const fakeKeystore = Buffer.from("real-keystore-bytes").toString("base64");
    const result = f.run({
      ANDROID_KEYSTORE_BASE64: fakeKeystore,
      ANDROID_KEYSTORE_PASSWORD: "super-secret-store-pass",
      ANDROID_KEY_ALIAS: "starrail-release",
      ANDROID_KEY_PASSWORD: "super-secret-key-pass",
    });

    expect(result.status).toBe(0);
    const expectedApk = join(f.outputDir, "StarRailAutoTools_1.2.3_android-arm64-v8a.apk");
    expect(existsSync(expectedApk)).toBe(true);
    expect(existsSync(`${expectedApk}.sha256`)).toBe(true);

    const log = readFileSync(f.logFile, "utf8");
    expect(log).toContain("zipalign -P 16 -f 4");
    expect(log).toContain("--ks-pass env:STARRAIL_KS_PASS");
    expect(log).toContain("--key-pass env:STARRAIL_KEY_PASS");
    expect(log).not.toContain("super-secret-store-pass");
    expect(log).not.toContain("super-secret-key-pass");
    expect(log).not.toContain("keytool");
  });

  it("fails fast when only a subset of signing secrets is provided", () => {
    const f = createFixture();
    const result = f.run({
      ANDROID_KEYSTORE_BASE64: Buffer.from("partial").toString("base64"),
      ANDROID_KEY_ALIAS: "starrail-release",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ANDROID_KEYSTORE_PASSWORD");
    expect(result.stderr).toContain("ANDROID_KEY_PASSWORD");
    expect(existsSync(f.outputDir)).toBe(false);
  });

  it("falls back to adhoc self-signing and legacy zipalign -p when secrets are absent", () => {
    const f = createFixture({ zipalignSupportsP: false });
    const result = f.run({});

    expect(result.status).toBe(0);
    const files = readdirSync(f.outputDir).sort();
    expect(files).toEqual([
      "StarRailAutoTools_1.2.3_android-arm64-v8a-adhoc.apk",
      "StarRailAutoTools_1.2.3_android-arm64-v8a-adhoc.apk.sha256",
    ]);
    const log = readFileSync(f.logFile, "utf8");
    expect(log).toContain("keytool -genkeypair");
    expect(log).toContain("zipalign -p -f 4");
  });

  it("propagates apksigner verify failure", () => {
    const f = createFixture({ verifyExitCode: 17 });
    const result = f.run({});
    expect(result.status).toBe(17);
  });
});
