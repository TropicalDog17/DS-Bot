#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'android-apk: %s\n' "$*" >&2
  exit 1
}

mobile="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(dirname -- "$mobile")"
check="$mobile/scripts/android-apk.mjs"

if [[ -n ${JAVA_HOME:-} ]]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi

if [[ $# == 2 && $1 == --check ]]; then
  printf 'APK: %s\n' "$(node -p 'require("node:path").resolve(process.argv[1])' -- "$2")"
  exec node "$check" "$2"
fi
[[ $# == 0 ]] || fail 'usage: android-apk.sh [--check <apk>]'

abi="${DSBOT_ANDROID_ABI:-arm64-v8a}"
case "$abi" in
  arm64-v8a) arch=arm64 ;;
  x86_64) arch=x86_64 ;;
  *) fail "DSBOT_ANDROID_ABI must be arm64-v8a or x86_64, not $abi" ;;
esac
export DSBOT_ANDROID_ABI="$abi"

export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[[ -d "$ANDROID_HOME" ]] || fail 'set ANDROID_HOME to the Android SDK directory'
export ANDROID_HOME="$(cd -- "$ANDROID_HOME" && pwd)"
[[ -x "$mobile/node_modules/.bin/expo" && -d "$repo/link/node_modules" ]] ||
  fail 'run npm ci in link/ and mobile/ first'

if [[ -n ${DSBOT_ANDROID_KEYSTORE:-} ]]; then
  [[ -f "$DSBOT_ANDROID_KEYSTORE" ]] || fail 'DSBOT_ANDROID_KEYSTORE must point to a keystore file'
  [[ -n ${DSBOT_ANDROID_KEYSTORE_PASSWORD:-} && -n ${DSBOT_ANDROID_KEY_ALIAS:-} ]] ||
    fail 'set DSBOT_ANDROID_KEYSTORE_PASSWORD and DSBOT_ANDROID_KEY_ALIAS for upload-key signing'
  if [[ "$DSBOT_ANDROID_KEYSTORE" != /* ]]; then
    export DSBOT_ANDROID_KEYSTORE="$PWD/$DSBOT_ANDROID_KEYSTORE"
  fi
elif [[ -n ${DSBOT_ANDROID_KEYSTORE_PASSWORD:-}${DSBOT_ANDROID_KEY_ALIAS:-}${DSBOT_ANDROID_KEY_PASSWORD:-} ]]; then
  fail 'set DSBOT_ANDROID_KEYSTORE or unset the other signing variables to use debug signing'
fi

stage="$(mktemp -d "${TMPDIR:-/tmp}/dsbot-android-apk.XXXXXX")"
pending=''
cleanup() {
  rm -rf -- "$stage"
  if [[ -n "$pending" ]]; then
    rm -f -- "$pending"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Staging Android build in %s\n' "$stage"
mkdir -p "$stage"/{mobile,link,ds-bot/src}
cp -pR "$mobile"/{App.tsx,app.config.js,app.json,assets,index.ts,metro.config.js,node_modules,package.json,plugins,src,tsconfig.json,tsconfig.ds-bot.json} "$stage/mobile/"
cp -pR "$repo/link"/{node_modules,package.json,src} "$stage/link/"
cp -pR "$repo/ds-bot"/{package.json,tsconfig.json} "$stage/ds-bot/"
cp -pR "$repo/ds-bot/src"/{client,shared} "$stage/ds-bot/src/"

if ! (cd -- "$stage/mobile" && EXPO_NO_DOTENV=1 ./node_modules/.bin/expo prebuild --platform android --no-install); then
  fail 'Expo prebuild failed'
fi
if ! (cd -- "$stage/mobile/android" && ./gradlew assembleRelease --no-daemon --console=plain -PreactNativeArchitectures="$abi"); then
  fail 'Gradle assembleRelease failed'
fi

apk="$stage/mobile/android/app/build/outputs/apk/release/app-release.apk"
metadata="$(DSBOT_ANDROID_ABI="$abi" node "$check" "$apk")"
version="$(node -p 'require(process.argv[1]).version' "$stage/ds-bot/package.json")"
mkdir -p "$mobile/dist"
output="$mobile/dist/DS-Bot-$version-release-$arch.apk"
pending="$(mktemp "$mobile/dist/.android-apk.XXXXXX")"
cp -p "$apk" "$pending"
mv -f -- "$pending" "$output"
pending=''
printf 'APK: %s\n%s\n' "$output" "$metadata"
