#!/usr/bin/env bash
set -euo pipefail

KEY_DIR="$HOME/.tauri"
KEYSTORE_PATH="$KEY_DIR/starrail-android-release.jks"
KEY_ALIAS="starrail-release"

if [[ -e "$KEYSTORE_PATH" ]]; then
  echo "密钥库已存在：$KEYSTORE_PATH" >&2
  echo "为避免覆盖已安装用户信任的 Android 签名密钥，本脚本不会自动重新生成。" >&2
  exit 1
fi

for tool in keytool openssl base64; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "未找到 $tool，请先安装 JDK 17+ / OpenSSL 后重试。" >&2
    exit 1
  fi
done

mkdir -p "$KEY_DIR"
PASSWORD="$(openssl rand -base64 32 | tr -d '\n/+=' | cut -c1-32)"

export STARRAIL_ANDROID_SETUP_PASS="$PASSWORD"
keytool -genkeypair \
  -v \
  -keystore "$KEYSTORE_PATH" \
  -storetype PKCS12 \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000 \
  -alias "$KEY_ALIAS" \
  -dname "CN=StarRail Auto Tools, O=StarRailAutoTools, C=CN" \
  -storepass:env STARRAIL_ANDROID_SETUP_PASS \
  -keypass:env STARRAIL_ANDROID_SETUP_PASS
chmod 600 "$KEYSTORE_PATH"

KEYSTORE_BASE64="$(base64 < "$KEYSTORE_PATH" | tr -d '\n')"

cat <<EOF

Android 发布密钥库已生成。请将下面四个值分别保存到 GitHub 仓库的 Actions Secrets；
不要提交密钥文件到仓库，也不要发送给其他人。

ANDROID_KEYSTORE_BASE64
$KEYSTORE_BASE64

ANDROID_KEYSTORE_PASSWORD
$PASSWORD

ANDROID_KEY_ALIAS
$KEY_ALIAS

ANDROID_KEY_PASSWORD
$PASSWORD

密钥库已保存到：$KEYSTORE_PATH
请立即离线备份该密钥库与密码；丢失后已安装的手机将无法直接覆盖升级。
EOF
