// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.content.Context
import androidx.core.content.edit
import com.ichi2.anki.common.preferences.sharedPrefs
import com.ichi2.anki.utils.ext.convertToString
import org.json.JSONObject
import timber.log.Timber

/**
 * カード表示エリアの本文を、その場で stone-engine.js で組版に置き換えるフォーク独自機能。
 *
 * カードHTML（従来レビュアー）／シェルHTML（新レビュアー）の末尾に
 * stone-engine.js（バンドル）と初期化スクリプト・設定を差し込み、WebView 内で
 * プレーンテキスト中心のカードだけを縦書き／横書きに組み直す。
 * 画像・音声・入力欄などを含むカードはスクリプト側で判定して通常表示のままにする。
 *
 * 設定はデフォルト SharedPreferences に保存し、設定画面（外観）からも変更できる。
 */
object VerticalTypeset {
    enum class Mode(
        val prefValue: String,
    ) {
        VERTICAL("vertical"),
        HORIZONTAL("horizontal"),
        OFF("off"),
        ;

        companion object {
            fun fromPref(value: String?): Mode = entries.firstOrNull { it.prefValue == value } ?: VERTICAL
        }
    }

    enum class Font(
        val prefValue: String,
        val assetFile: String,
        val familyName: String,
        val cssStack: String,
    ) {
        ZENKAKU(
            "zenkaku",
            "ZenKakuGothicNew.ttf",
            "Zen Kaku Gothic New",
            "\"Zen Kaku Gothic New\", \"Noto Sans JP\", \"Shippori Mincho\", sans-serif",
        ),
        NOTO(
            "noto",
            "NotoSansJP.ttf",
            "Noto Sans JP",
            "\"Noto Sans JP\", \"Zen Kaku Gothic New\", \"Shippori Mincho\", sans-serif",
        ),
        SHIPPORI(
            "shippori",
            "ShipporiMincho.ttf",
            "Shippori Mincho",
            "\"Shippori Mincho\", \"Zen Kaku Gothic New\", \"Noto Sans JP\", serif",
        ),
        ;

        companion object {
            fun fromPref(value: String?): Font = entries.firstOrNull { it.prefValue == value } ?: ZENKAKU
        }
    }

    /** 現在の組版設定一式。既定値はユーザーが確定したスクショ値。 */
    data class Settings(
        val mode: Mode = Mode.VERTICAL,
        val font: Font = Font.ZENKAKU,
        val fontSize: Int = 18,
        val letterSpacing: Float = 0.5f,
        val lineHeightScale: Float = 2.0f,
        val paddingY: Int = 32,
        val paddingX: Int = 24,
        val dividesByWords: Boolean = false,
        /** 英数字（欧文・数字）の日本語に対する相対サイズ（%）。既定 95 は
         * エンジン組み込みの latin スケールで、v5 までの見た目を維持する。 */
        val latinScalePercent: Int = 95,
    )

    const val KEY_MODE = "verticalTypesetMode"
    const val KEY_FONT = "verticalTypesetFont"
    const val KEY_FONT_SIZE = "verticalTypesetFontSize"
    const val KEY_LETTER_SPACING = "verticalTypesetLetterSpacing"
    const val KEY_LINE_HEIGHT = "verticalTypesetLineHeight"
    const val KEY_PADDING_Y = "verticalTypesetPaddingY"
    const val KEY_PADDING_X = "verticalTypesetPaddingX"
    const val KEY_DIVIDES_BY_WORDS = "verticalTypesetDivideByWords"
    const val KEY_LATIN_SCALE = "verticalTypesetLatinScale"

    /** v2 までの ON/OFF 設定。KEY_MODE 未設定のときの移行元として読む。 */
    private const val LEGACY_KEY_ENABLED = "verticalTypesetEnabled"

    private const val ASSET_DIR = "vertical_reader"

    @Volatile
    private var cachedBundle: String? = null

    fun settings(context: Context): Settings {
        val prefs = context.sharedPrefs()
        val mode =
            if (prefs.contains(KEY_MODE)) {
                Mode.fromPref(prefs.getString(KEY_MODE, null))
            } else if (prefs.contains(LEGACY_KEY_ENABLED)) {
                // v2 の boolean 設定を引き継ぐ
                if (prefs.getBoolean(LEGACY_KEY_ENABLED, true)) Mode.VERTICAL else Mode.OFF
            } else {
                Mode.VERTICAL
            }
        return Settings(
            mode = mode,
            font = Font.fromPref(prefs.getString(KEY_FONT, null)),
            fontSize = prefs.getInt(KEY_FONT_SIZE, 18).coerceIn(12, 32),
            letterSpacing = prefs.getString(KEY_LETTER_SPACING, null)?.toFloatOrNull()?.coerceIn(0f, 5f) ?: 0.5f,
            lineHeightScale = prefs.getString(KEY_LINE_HEIGHT, null)?.toFloatOrNull()?.coerceIn(1.2f, 3.0f) ?: 2.0f,
            paddingY = prefs.getInt(KEY_PADDING_Y, 32).coerceIn(0, 64),
            paddingX = prefs.getInt(KEY_PADDING_X, 24).coerceIn(0, 48),
            dividesByWords = prefs.getBoolean(KEY_DIVIDES_BY_WORDS, false),
            latinScalePercent = prefs.getInt(KEY_LATIN_SCALE, 95).coerceIn(50, 100),
        )
    }

    /** 設定一式を保存する（設定画面・学習中メニューの共通の保存先）。 */
    fun saveSettings(
        context: Context,
        settings: Settings,
    ) {
        context.sharedPrefs().edit {
            putString(KEY_MODE, settings.mode.prefValue)
            putString(KEY_FONT, settings.font.prefValue)
            putInt(KEY_FONT_SIZE, settings.fontSize.coerceIn(12, 32))
            putString(KEY_LETTER_SPACING, settings.letterSpacing.coerceIn(0f, 5f).toString())
            putString(KEY_LINE_HEIGHT, settings.lineHeightScale.coerceIn(1.2f, 3.0f).toString())
            putInt(KEY_PADDING_Y, settings.paddingY.coerceIn(0, 64))
            putInt(KEY_PADDING_X, settings.paddingX.coerceIn(0, 48))
            putBoolean(KEY_DIVIDES_BY_WORDS, settings.dividesByWords)
            putInt(KEY_LATIN_SCALE, settings.latinScalePercent.coerceIn(50, 100))
            putBoolean(LEGACY_KEY_ENABLED, settings.mode != Mode.OFF)
        }
    }

    /** スクリプトへ渡す設定 JSON（差し込み時と学習中の再適用で共用）。 */
    fun configJson(settings: Settings): String =
        JSONObject().apply {
            put("mode", settings.mode.prefValue)
            put("fontFamilyName", settings.font.familyName)
            put("fontFamily", settings.font.cssStack)
            put("fontSize", settings.fontSize)
            put("letterSpacing", settings.letterSpacing.toDouble())
            put("lineHeightScale", settings.lineHeightScale.toDouble())
            put("paddingY", settings.paddingY)
            put("paddingX", settings.paddingX)
            put("dividesByWords", settings.dividesByWords)
            put("latinScale", settings.latinScalePercent / 100.0)
        }.toString()

    fun isEnabled(context: Context): Boolean = settings(context).mode != Mode.OFF

    fun setMode(
        context: Context,
        mode: Mode,
    ) {
        context.sharedPrefs().edit {
            putString(KEY_MODE, mode.prefValue)
            // 旧設定も揃えておく（旧い読み取り経路との不整合防止）
            putBoolean(LEGACY_KEY_ENABLED, mode != Mode.OFF)
        }
    }

    /** v2 互換の ON/OFF 切替。OFF のときは縦書きに戻すのではなく OFF を保持する。 */
    fun setEnabled(
        context: Context,
        enabled: Boolean,
    ) {
        if (enabled) {
            if (settings(context).mode == Mode.OFF) setMode(context, Mode.VERTICAL)
        } else {
            setMode(context, Mode.OFF)
        }
    }

    /**
     * カードHTMLに組版用のスタイル・設定・スクリプトを差し込む。
     * 差し込みに失敗した場合は元のHTMLをそのまま返す（通常表示にフォールバック）。
     *
     * @param includeWhenOff モードが OFF でも差し込む（新レビュアー用：学習中の
     * メニューから ON に切り替えるため、スクリプト側のフックだけは常駐させる）
     */
    fun injectHtml(
        context: Context,
        html: String,
        includeWhenOff: Boolean = false,
    ): String {
        val current = settings(context)
        if (current.mode == Mode.OFF && !includeWhenOff) return html
        val snippet =
            try {
                buildSnippet(context, current)
            } catch (e: Exception) {
                Timber.w(e, "VerticalTypeset: failed to load assets; leaving card HTML unchanged")
                return html
            }
        return if (html.contains(BODY_CLOSE)) {
            html.replace(BODY_CLOSE, snippet + BODY_CLOSE)
        } else {
            html + snippet
        }
    }

    private fun buildSnippet(
        context: Context,
        settings: Settings,
    ): String {
        val css = context.assets.open("$ASSET_DIR/vertical_typeset.css").convertToString()
        val config = configJson(settings)
        return buildString {
            append("<style>\n")
            append(css)
            append("\n</style>\n")
            append("<script>window.__vrConfig = ")
            append(config)
            append(";</script>\n")
            append("<script type=\"text/plain\" id=\"stone-bundle\">")
            append(bundle(context))
            append("</script>\n")
            append("<script src=\"file:///android_asset/$ASSET_DIR/vertical_typeset.js\"></script>\n")
        }
    }

    private fun bundle(context: Context): String =
        cachedBundle ?: synchronized(this) {
            cachedBundle ?: context.assets
                .open("$ASSET_DIR/stone-engine.bundle.mjs")
                .convertToString()
                .also { cachedBundle = it }
        }

    private const val BODY_CLOSE = "</body>"
}
