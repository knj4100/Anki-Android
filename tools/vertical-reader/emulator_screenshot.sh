#!/usr/bin/env bash
# エミュレータ上で APK をインストールし、サンプルデッキを取り込んで
# レビュー画面（表面／裏面）のスクリーンショットを撮る。
# reactivecircus/android-emulator-runner の script から実行される前提。
set -u
cd "$(dirname "$0")/../.."

PKG=com.ichi2.anki
OUT=screenshots
DBG=emulator-debug
mkdir -p "$OUT" "$DBG"

APK=$(ls AnkiDroid/build/outputs/apk/full/debug/*x86_64*debug.apk | head -1)
echo "Installing: $APK"
adb install -r "$APK" || { echo "INSTALL_FAILED"; exit 1; }

adb shell settings put global window_animation_scale 0 || true
adb shell settings put global transition_animation_scale 0 || true
adb shell settings put global animator_duration_scale 0 || true
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true

adb push sample.apkg /sdcard/Download/sample.apkg

dump_ui() {
  adb shell uiautomator dump /sdcard/window_dump.xml >/dev/null 2>&1
  adb pull /sdcard/window_dump.xml "$DBG/ui.xml" >/dev/null 2>&1
}
tap_match() {
  local xy
  xy=$(python3 tools/vertical-reader/tap_text.py "$DBG/ui.xml" "$@") || return 1
  echo "TAP [$*] -> $xy"
  adb shell input tap $xy
  sleep 2
}
ui_has() {
  python3 tools/vertical-reader/tap_text.py "$DBG/ui.xml" "$1" >/dev/null 2>&1
}

# インポート intent でアプリを起動する（失敗したら通常起動に切り替え）
adb shell am start -a android.intent.action.VIEW \
  -d file:///sdcard/Download/sample.apkg -t '*/*' || \
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1

# 初回起動フロー／インポート確認／デッキ一覧を、表示テキストを見ながら進める
REACHED=""
for i in $(seq 1 45); do
  dump_ui
  cp "$DBG/ui.xml" "$DBG/ui_step_$i.xml" 2>/dev/null || true
  if ui_has "Show Answer" || ui_has "解答を表示"; then
    echo "Reviewer (question side) reached at step $i"
    REACHED="front"
    break
  fi
  if ui_has "Vertical Sample"; then
    tap_match "Vertical Sample"
    continue
  fi
  tap_match "Import" "インポート" "Add" "追加" \
    "Get started" "Continue" "Continue without" "OK" "Allow" "許可" \
    "Don't allow" "許可しない" "Deny" "No thanks" "Not now" "Later" \
    "Skip" "Dismiss" "Close" "始める" "続ける" "あとで" "スキップ" || sleep 2
done

if [ "$REACHED" = "front" ]; then
  sleep 3
  adb exec-out screencap -p > "$OUT/reviewer_front.png"
  echo "Saved $OUT/reviewer_front.png"
  dump_ui
  if tap_match "Show Answer" "解答を表示"; then
    sleep 3
    adb exec-out screencap -p > "$OUT/reviewer_back.png"
    echo "Saved $OUT/reviewer_back.png"
  else
    echo "Show Answer button not found for back side"
  fi
else
  echo "Reviewer was not reached"
fi

adb logcat -d -t 800 > "$DBG/logcat.txt" 2>/dev/null || true
dump_ui

ls -la "$OUT"
[ -f "$OUT/reviewer_front.png" ]
