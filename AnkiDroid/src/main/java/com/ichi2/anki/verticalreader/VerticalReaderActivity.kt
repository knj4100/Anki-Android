// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.webkit.WebView
import android.webkit.WebViewClient
import com.ichi2.anki.AnkiActivity
import com.ichi2.anki.R
import org.json.JSONObject
import timber.log.Timber

/**
 * 縦書きリーダー画面。
 *
 * レビュー画面のメニュー「縦書きで表示」から起動され、現在のカードの
 * プレーンテキストを stone-engine.js（assets 内蔵）で縦書き組版して表示する。
 * 組版の既定値は PoC で確定したユーザー設定値に合わせ、リーダー側の
 * reader.html に固定している。
 */
class VerticalReaderActivity : AnkiActivity() {
    private lateinit var webView: WebView
    private var cardText: String = ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cardText = intent.getStringExtra(EXTRA_TEXT) ?: ""
        title = getString(R.string.vertical_reader_title)

        webView = WebView(this)
        webView.settings.javaScriptEnabled = true
        webView.webViewClient =
            object : WebViewClient() {
                override fun onPageFinished(
                    view: WebView?,
                    url: String?,
                ) {
                    super.onPageFinished(view, url)
                    // JSONObject.quote で安全に JS 文字列リテラル化して渡す
                    val js = "window.setCardText(${JSONObject.quote(cardText)});"
                    webView.evaluateJavascript(js, null)
                }
            }
        setContentView(webView)
        webView.loadUrl(READER_URL)
        Timber.i("VerticalReaderActivity:: showing %d chars", cardText.length)
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_TEXT = "com.ichi2.anki.verticalreader.EXTRA_TEXT"
        private const val READER_URL = "file:///android_asset/vertical_reader/reader.html"

        fun getIntent(
            context: Context,
            text: String,
        ): Intent =
            Intent(context, VerticalReaderActivity::class.java).apply {
                putExtra(EXTRA_TEXT, text)
            }
    }
}
