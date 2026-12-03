// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.content.Context
import androidx.core.content.edit
import com.ichi2.anki.common.preferences.sharedPrefs
import com.ichi2.anki.utils.ext.convertToString
import timber.log.Timber

/**
 * カード表示エリアの本文を、その場で縦書き組版に置き換えるフォーク独自機能。
 *
 * カードHTMLの末尾に stone-engine.js（バンドル）と初期化スクリプトを差し込み、
 * WebView 内でプレーンテキスト中心のカードだけを縦書きに組み直す。
 * 画像・音声・入力欄などを含むカードはスクリプト側で判定して通常表示のままにする。
 */
object VerticalTypeset {
    /** 設定キー。既定は ON。 */
    const val PREF_KEY = "verticalTypesetEnabled"

    private const val ASSET_DIR = "vertical_reader"

    @Volatile
    private var cachedSnippet: String? = null

    fun isEnabled(context: Context): Boolean = context.sharedPrefs().getBoolean(PREF_KEY, true)

    fun setEnabled(
        context: Context,
        enabled: Boolean,
    ) {
        context.sharedPrefs().edit { putBoolean(PREF_KEY, enabled) }
    }

    /**
     * カードHTMLに縦書き組版用のスタイルとスクリプトを差し込む。
     * 差し込みに失敗した場合は元のHTMLをそのまま返す（通常表示にフォールバック）。
     */
    fun injectHtml(
        context: Context,
        html: String,
    ): String {
        val snippet =
            try {
                snippet(context)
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

    private fun snippet(context: Context): String =
        cachedSnippet ?: synchronized(this) {
            cachedSnippet ?: buildSnippet(context).also { cachedSnippet = it }
        }

    private fun buildSnippet(context: Context): String {
        val assets = context.assets
        val css = assets.open("$ASSET_DIR/vertical_typeset.css").convertToString()
        val bundle = assets.open("$ASSET_DIR/stone-engine.bundle.mjs").convertToString()
        return buildString {
            append("<style>\n")
            append(css)
            append("\n</style>\n")
            append("<script type=\"text/plain\" id=\"stone-bundle\">")
            append(bundle)
            append("</script>\n")
            append("<script src=\"file:///android_asset/$ASSET_DIR/vertical_typeset.js\"></script>\n")
        }
    }

    private const val BODY_CLOSE = "</body>"
}
