#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APK_INPUT_DIR="${APK_INPUT_DIR:-src-tauri/gen/android/app/build/outputs/apk}"
APK_OUTPUT_DIR="${APK_OUTPUT_DIR:-release-android}"
APK_TARGET="${APK_TARGET:-aarch64}"

case "$APK_TARGET" in
  aarch64)
    ABI_LABEL="arm64-v8a"
    ;;
  universal)
    ABI_LABEL="universal"
    ;;
  *)
    ABI_LABEL="$APK_TARGET"
    ;;
esac

if [[ -z "${APP_VERSION:-}" ]]; then
  APP_VERSION="$(node -e 'const fs = require("node:fs"); console.log(JSON.parse(fs.readFileSync("package.json", "utf8")).version);')"
fi
if [[ -z "$APP_VERSION" ]]; then
  echo "无法确定 APP_VERSION，请检查 package.json 或显式设置 APP_VERSION。" >&2
  exit 1
fi

# Validate signing secrets atomically: either all 4 present (release) or all 4 empty (adhoc).
KS_B64="${ANDROID_KEYSTORE_BASE64:-}"
KS_PASS="${ANDROID_KEYSTORE_PASSWORD:-}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-}"
KEY_PASS="${ANDROID_KEY_PASSWORD:-}"

missing_vars=()
present_count=0
for pair in \
  "ANDROID_KEYSTORE_BASE64:${KS_B64}" \
  "ANDROID_KEYSTORE_PASSWORD:${KS_PASS}" \
  "ANDROID_KEY_ALIAS:${KEY_ALIAS}" \
  "ANDROID_KEY_PASSWORD:${KEY_PASS}"; do
  name="${pair%%:*}"
  val="${pair#*:}"
  if [[ -n "$val" ]]; then
    present_count=$((present_count + 1))
  else
    missing_vars+=("$name")
  fi
done

if [[ "$present_count" -eq 4 ]]; then
  SIGNING_MODE="release"
elif [[ "$present_count" -eq 0 ]]; then
  SIGNING_MODE="adhoc"
else
  echo "Android 签名密钥配置不完整，缺少以下环境变量：${missing_vars[*]}" >&2
  echo "请补齐全部 4 个 Secrets（release 模式），或全部留空以使用临时自签名（adhoc 模式）。" >&2
  exit 1
fi

resolve_build_tools_dir() {
  if [[ -n "${ANDROID_BUILD_TOOLS_DIR:-}" ]]; then
    echo "$ANDROID_BUILD_TOOLS_DIR"
    return 0
  fi
  local sdk_dir="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -n "$sdk_dir" && -d "$sdk_dir/build-tools" ]]; then
    local candidate
    while IFS= read -r candidate; do
      if [[ -x "$candidate/zipalign" && -x "$candidate/apksigner" ]]; then
        echo "$candidate"
        return 0
      fi
    done < <(find "$sdk_dir/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -r)
  fi
  echo ""
}

BUILD_TOOLS_DIR="$(resolve_build_tools_dir)"
if [[ -n "$BUILD_TOOLS_DIR" ]]; then
  ZIPALIGN="$BUILD_TOOLS_DIR/zipalign"
  APKSIGNER="$BUILD_TOOLS_DIR/apksigner"
else
  ZIPALIGN="$(command -v zipalign || true)"
  APKSIGNER="$(command -v apksigner || true)"
fi

if [[ -z "$ZIPALIGN" || ! -x "$ZIPALIGN" ]]; then
  echo "未找到可执行的 zipalign，请设置 ANDROID_BUILD_TOOLS_DIR 或 ANDROID_HOME。" >&2
  exit 1
fi
if [[ -z "$APKSIGNER" || ! -x "$APKSIGNER" ]]; then
  echo "未找到可执行的 apksigner，请设置 ANDROID_BUILD_TOOLS_DIR 或 ANDROID_HOME。" >&2
  exit 1
fi

if [[ ! -d "$APK_INPUT_DIR" ]]; then
  echo "APK 输入目录不存在：$APK_INPUT_DIR" >&2
  exit 1
fi

find_release_apk() {
  local -a candidates=()
  local path
  while IFS= read -r path; do
    candidates+=("$path")
  done < <(find "$APK_INPUT_DIR" -type f -name '*-release-unsigned.apk' ! -path '*/androidTest/*' | sort)

  if [[ "${#candidates[@]}" -eq 0 ]]; then
    while IFS= read -r path; do
      candidates+=("$path")
    done < <(find "$APK_INPUT_DIR" -type f -name '*-release.apk' ! -path '*/androidTest/*' | sort)
  fi

  if [[ "${#candidates[@]}" -eq 0 ]]; then
    return 1
  fi

  if [[ "${#candidates[@]}" -eq 1 ]]; then
    echo "${candidates[0]}"
    return 0
  fi

  for path in "${candidates[@]}"; do
    if [[ "$path" == *universal* ]]; then
      echo "$path"
      return 0
    fi
  done

  echo "${candidates[0]}"
}

INPUT_APK="$(find_release_apk || true)"
if [[ -z "$INPUT_APK" ]]; then
  echo "未在 $APK_INPUT_DIR 下找到 release APK。" >&2
  echo "当前目录内容：" >&2
  find "$APK_INPUT_DIR" -maxdepth 5 >&2 || true
  exit 1
fi

tmp_dir="$(mktemp -d -t starrail-android-sign.XXXXXX)"
trap 'rm -rf "$tmp_dir"' EXIT

if [[ "$SIGNING_MODE" == "release" ]]; then
  keystore_path="$tmp_dir/release.jks"
  cleaned_b64="$(printf '%s' "$KS_B64" | tr -d '[:space:]')"
  if printf '%s' "$cleaned_b64" | base64 -d > "$keystore_path" 2>/dev/null; then
    :
  else
    printf '%s' "$cleaned_b64" | base64 -D > "$keystore_path"
  fi
  if [[ ! -s "$keystore_path" ]]; then
    echo "ANDROID_KEYSTORE_BASE64 解码结果为空。" >&2
    exit 1
  fi
  key_alias="$KEY_ALIAS"
  STARRAIL_KS_PASS="$KS_PASS"
  STARRAIL_KEY_PASS="$KEY_PASS"
  output_name="StarRailAutoTools_${APP_VERSION}_android-${ABI_LABEL}.apk"
else
  if ! command -v keytool >/dev/null 2>&1; then
    echo "adhoc 签名模式需要 keytool，但未在 PATH 中找到。" >&2
    exit 1
  fi
  keystore_path="$tmp_dir/adhoc.p12"
  key_alias="starrail-adhoc"
  if command -v openssl >/dev/null 2>&1; then
    adhoc_pass="$(openssl rand -hex 24)"
  else
    adhoc_pass="starrail-adhoc-ci-temp"
  fi
  STARRAIL_KS_PASS="$adhoc_pass"
  STARRAIL_KEY_PASS="$adhoc_pass"
  export STARRAIL_KS_PASS STARRAIL_KEY_PASS
  keytool -genkeypair \
    -keystore "$keystore_path" \
    -storetype PKCS12 \
    -keyalg RSA \
    -keysize 2048 \
    -validity 365 \
    -alias "$key_alias" \
    -dname "CN=StarRail Auto Tools CI, O=StarRailAutoTools, C=CN" \
    -storepass:env STARRAIL_KS_PASS \
    -keypass:env STARRAIL_KEY_PASS \
    >/dev/null
  output_name="StarRailAutoTools_${APP_VERSION}_android-${ABI_LABEL}-adhoc.apk"
fi

export STARRAIL_KS_PASS STARRAIL_KEY_PASS

mkdir -p "$APK_OUTPUT_DIR"
aligned_apk="$tmp_dir/aligned.apk"
output_apk="${APK_OUTPUT_DIR}/${output_name}"
sha256_path="${output_apk}.sha256"

# Android 15/16 requires 16KB page alignment when supported by build-tools 35+.
zipalign_help="$("$ZIPALIGN" --help 2>&1 || true)"
if printf '%s' "$zipalign_help" | grep -q -- '-P'; then
  "$ZIPALIGN" -P 16 -f 4 "$INPUT_APK" "$aligned_apk"
else
  "$ZIPALIGN" -p -f 4 "$INPUT_APK" "$aligned_apk"
fi

"$APKSIGNER" sign \
  --ks "$keystore_path" \
  --ks-key-alias "$key_alias" \
  --ks-pass env:STARRAIL_KS_PASS \
  --key-pass env:STARRAIL_KEY_PASS \
  --out "$output_apk" \
  "$aligned_apk"

"$APKSIGNER" verify --verbose "$output_apk"

if command -v sha256sum >/dev/null 2>&1; then
  sha256_value="$(sha256sum "$output_apk" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  sha256_value="$(shasum -a 256 "$output_apk" | awk '{print $1}')"
else
  echo "未找到 sha256sum 或 shasum，无法生成校验文件。" >&2
  exit 1
fi

printf '%s  %s\n' "$sha256_value" "$output_name" > "$sha256_path"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "apk_path=${output_apk}"
    echo "apk_name=${output_name}"
    echo "sha256_path=${sha256_path}"
    echo "sha256=${sha256_value}"
    echo "signing_mode=${SIGNING_MODE}"
  } >> "$GITHUB_OUTPUT"
fi

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### Android APK 构建完成"
    echo ""
    echo "| 项目 | 值 |"
    echo "| --- | --- |"
    echo "| 版本 | \`${APP_VERSION}\` |"
    echo "| 目标架构 | \`${APK_TARGET}\` (\`${ABI_LABEL}\`) |"
    echo "| 签名模式 | \`${SIGNING_MODE}\` |"
    echo "| 文件名 | \`${output_name}\` |"
    echo "| SHA-256 | \`${sha256_value}\` |"
    if [[ "$SIGNING_MODE" == "adhoc" ]]; then
      echo ""
      echo "> 注意：本次未配置固定 Android 签名密钥，使用了 CI 临时自签名（\`-adhoc\`）。"
      echo "> 该包可直接安装体验，但后续新构建无法覆盖安装保留本地数据；如需长期覆盖升级，请在本地运行 \`bash setup-android-signing.sh\` 并配置 4 个 GitHub Secrets。"
    fi
  } >> "$GITHUB_STEP_SUMMARY"
fi

echo "已完成 APK 对齐与签名（${SIGNING_MODE}）：${output_apk}"
