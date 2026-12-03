#!/usr/bin/env bash
# エミュレータ上で APK をインストールし、サンプルコレクションを事前配置して
# レビュー画面（表面／裏面）のスクリーンショットを撮る。
# reactivecircus/android-emulator-runner の script から実行される前提。
# v4 からは「新しい学習画面」を有効化した状態で撮影する（下記 prefs 書き込み）。
#
# 前回（run 47009939393）の失敗分析に基づく作り替え：
# - 前回は UI ダンプ全45ステップがランチャー画面で、アプリが一度も起動して
#   いなかった。原因は (1) 起動に使った VIEW intent が失敗しても終了コード
#   0 を返すためフォールバックが発動しなかった、(2) パッケージ名が
#   com.ichi2.anki で誤っていた（debug ビルドは applicationIdSuffix で
#   com.ichi2.anki.debug になる）。
# - 今回の方針：
#   * 起動は IntentHandler をコンポーネント明示で行い、UI ダンプで
#     アプリが前面にいることを検証してから次へ進む。
#   * コレクションは .apkg のインポート UI を使わず、collection.anki2 を
#     既定のコレクション置き場（アプリ専用外部フォルダ配下の AnkiDroid/）
#     へ初回起動前に直接配置する。
#   * 各段階で UI ダンプを取り、想定テキストの有無を確認しながら進む。
set -u
cd "$(dirname "$0")/../.."

PKG=com.ichi2.anki.debug
MAIN="$PKG/com.ichi2.anki.IntentHandler"
# コレクション置き場は権限状態で変わる（selectAnkiDroidFolder）：
# PUBLIC（/sdcard/AnkiDroid）か APP_PRIVATE（アプリ専用外部フォルダ）。
# 試行3では片方だけに置いて空コレクションになったため、両方へ配置する。
COLL_DIRS="/sdcard/AnkiDroid /sdcard/Android/data/$PKG/files/AnkiDroid"
OUT=screenshots
DBG=emulator-debug
mkdir -p "$OUT" "$DBG"

log() { echo "[shot] $*"; }

APK=$(ls AnkiDroid/build/outputs/apk/full/debug/*x86_64*debug.apk | head -1)
log "Installing: $APK"
adb install -r "$APK" || { log "INSTALL_FAILED"; exit 1; }

adb shell settings put global window_animation_scale 0 || true
adb shell settings put global transition_animation_scale 0 || true
adb shell settings put global animator_duration_scale 0 || true
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
adb shell appops set --uid "$PKG" MANAGE_EXTERNAL_STORAGE allow || true

# --- 新しい学習画面を有効化（初回起動前に既定 SharedPreferences へ書き込む） ---
# Prefs.isNewStudyScreenEnabled はキー "newReviewerOptions"（既定 false）。
# debug ビルドは run-as が使えるので、アプリ未起動のうちに prefs ファイルを
# 直接配置する。ファイル名は PreferenceManager の既定名（<package>_preferences）。
cat > "$DBG/prefs.xml" <<'EOF'
<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <boolean name="newReviewerOptions" value="true" />
</map>
EOF
adb push "$DBG/prefs.xml" /sdcard/vr_prefs.xml >/dev/null
adb shell run-as "$PKG" mkdir -p shared_prefs || log "run-as mkdir failed"
adb shell run-as "$PKG" cp /sdcard/vr_prefs.xml "shared_prefs/${PKG}_preferences.xml" \
  || log "run-as cp failed"
adb shell run-as "$PKG" ls -la shared_prefs/ > "$DBG/prefs_dir.txt" 2>&1 || true
log "New study screen preference seeded"

# --- コレクションを事前配置（.apkg は zip。中身の collection.anki2 を取り出す） ---
rm -rf seed && mkdir -p seed
python3 -c "import zipfile; zipfile.ZipFile('sample.apkg').extract('collection.anki2', 'seed')" \
  || { log "APKG_EXTRACT_FAILED"; exit 1; }
for d in $COLL_DIRS; do
  adb shell mkdir -p "$d" || true
  adb push seed/collection.anki2 "$d/collection.anki2" \
    || { log "SEED_FAILED ($d)"; exit 1; }
  log "Seeded collection into $d"
done
adb shell ls -la /sdcard/AnkiDroid/ > "$DBG/storage_before.txt" 2>&1 || true
adb shell ls -la "/sdcard/Android/data/$PKG/files/AnkiDroid/" >> "$DBG/storage_before.txt" 2>&1 || true
adb logcat -c || true

dump_ui() {
  adb shell uiautomator dump /sdcard/window_dump.xml >/dev/null 2>&1
  adb pull /sdcard/window_dump.xml "$DBG/ui.xml" >/dev/null 2>&1
}
tap_match() {
  local xy
  xy=$(python3 tools/vertical-reader/tap_text.py "$DBG/ui.xml" "$@") || return 1
  log "TAP [$*] -> $xy"
  adb shell input tap $xy
  sleep 2
}
ui_has() {
  python3 tools/vertical-reader/tap_text.py "$DBG/ui.xml" "$1" >/dev/null 2>&1
}
in_app() {
  grep -q "package=\"$PKG\"" "$DBG/ui.xml" 2>/dev/null
}

# --- 起動（コンポーネント明示）し、アプリ画面に入れたか検証する ---
adb shell am start -W -n "$MAIN" || true
sleep 3
dump_ui
if ! in_app; then
  log "Explicit start did not foreground the app; trying monkey"
  adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 || true
  sleep 3
  dump_ui
fi
if ! in_app; then
  log "APP_DID_NOT_LAUNCH"
  adb shell dumpsys activity activities > "$DBG/activities.txt" 2>/dev/null || true
  exit 1
fi
log "App is in foreground"

# --- 段階を踏んでレビュー画面へ（イントロ→デッキ一覧→レビュー） ---
# 注意：古い WebView 警告ダイアログ（"The system WebView is outdated..."）は
# ボタンが "Learn More"（ブラウザを開く）しかないため、タップでは閉じない。
# BACK キーで閉じる。workflow 側も API 35 イメージ（WebView が新しい）に
# 切り替えており、そもそも出ないのが本筋。こちらは保険。
STUCK=0
REACHED=""
for i in $(seq 1 40); do
  dump_ui
  cp "$DBG/ui.xml" "$DBG/ui_step_$i.xml" 2>/dev/null || true
  if ! in_app; then
    # アプリ外（ランチャー等）に出てしまったら、BACK ではなく再起動で戻す
    log "Not in app at step $i; relaunching"
    adb shell am start -W -n "$MAIN" || true
    sleep 3
    continue
  fi
  # レビュー画面の判定：ボタン表記は "Show answer"（小文字 a）。
  # 試行4では "Show Answer" で探して一致せず、到達済みなのに迷走した。
  if ui_has "Show answer" || ui_has "Show Answer" || ui_has "解答を表示" \
    || grep -q "flashcard_layout_flip" "$DBG/ui.xml" 2>/dev/null; then
    log "Reviewer (question side) reached at step $i"
    REACHED="front"
    break
  fi
  if ui_has "Collection is empty"; then
    log "COLLECTION_EMPTY: seeded collection was not picked up"
    break
  fi
  if ui_has "WebView is outdated"; then
    log "Dismissing outdated-WebView dialog with BACK"
    adb shell input keyevent 4
    sleep 2
    continue
  fi
  if ui_has "Vertical Sample"; then
    tap_match "Vertical Sample"
    continue
  fi
  if tap_match "Get started" "Study" "Import" "インポート" \
    "Grant permission" "Continue" "OK" "Allow" "許可" \
    "Don't allow" "許可しない" "Deny" "No thanks" "Not now" "Later" \
    "Skip" "Dismiss" "Close" "続ける" "あとで" "スキップ"; then
    STUCK=0
  else
    STUCK=$((STUCK + 1))
    if [ "$STUCK" -ge 3 ]; then
      log "No tappable candidate for $STUCK steps; sending BACK once"
      adb shell input keyevent 4
      STUCK=0
    fi
    sleep 2
  fi
done

if [ "$REACHED" = "front" ]; then
  sleep 3
  adb exec-out screencap -p > "$OUT/reviewer_front.png"
  log "Saved $OUT/reviewer_front.png"
  dump_ui
  if tap_match "Show answer" "Show Answer" "解答を表示"; then
    sleep 3
    adb exec-out screencap -p > "$OUT/reviewer_back.png"
    log "Saved $OUT/reviewer_back.png"
  else
    log "Show Answer button not found for back side"
  fi
else
  log "Reviewer was not reached"
  adb exec-out screencap -p > "$OUT/last_state.png" || true
fi

adb logcat -d > "$DBG/logcat.txt" 2>/dev/null || true
adb shell ls -la /sdcard/AnkiDroid/ > "$DBG/storage_after.txt" 2>&1 || true
adb shell ls -la "/sdcard/Android/data/$PKG/files/AnkiDroid/" >> "$DBG/storage_after.txt" 2>&1 || true
dump_ui

ls -la "$OUT"
[ -f "$OUT/reviewer_front.png" ]
