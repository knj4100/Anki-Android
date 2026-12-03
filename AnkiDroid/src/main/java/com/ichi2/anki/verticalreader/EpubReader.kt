// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.content.Context
import android.net.Uri
import androidx.core.content.edit
import com.ichi2.anki.common.preferences.sharedPrefs
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.zip.ZipInputStream

/**
 * EPUB を開くフォーク独自機能の読み込み側。
 *
 * ZIP を展開し、META-INF/container.xml → OPF を辿って spine 順の
 * 章（XHTML 文字列）を返す。段落の抽出は WebView 側のスクリプト
 * （vertical_typeset.js）が行うため、ここでは文書の取り出しまでを担う。
 *
 * - 対象は DRM なしの EPUB のみ（encryption.xml があれば開かない）
 * - 画像などのバイナリは取り出さない（テキストのみ）
 * - 読書位置は書籍 ID（ファイル内容のハッシュ）ごとに
 *   デフォルト SharedPreferences へ保存する。Anki のコレクションや
 *   スケジューラには一切触れない。
 */
object EpubReader {
    data class Book(
        val bookId: String,
        val title: String,
        val chapters: List<String>,
    )

    /** DRM で保護された EPUB。 */
    class DrmException : Exception("EPUB is DRM protected")

    /** 構造を解釈できない EPUB。 */
    class ParseException(
        message: String,
    ) : Exception(message)

    private const val KEY_POSITION_PREFIX = "epubReaderPosition:"
    private const val KEY_PARAGRAPH_COUNT_PREFIX = "epubReaderParagraphCount:"
    private const val MAX_EPUB_BYTES = 300L * 1024 * 1024

    fun savedPosition(
        context: Context,
        bookId: String,
    ): Int = context.sharedPrefs().getInt(KEY_POSITION_PREFIX + bookId, 0).coerceAtLeast(0)

    fun savePosition(
        context: Context,
        bookId: String,
        index: Int,
    ) {
        context.sharedPrefs().edit {
            putInt(KEY_POSITION_PREFIX + bookId, index.coerceAtLeast(0))
        }
    }

    /** 段落総数（スクリプト側が抽出完了時に通知したもの。未通知なら null）。 */
    fun paragraphCount(
        context: Context,
        bookId: String,
    ): Int? =
        context.sharedPrefs().let { prefs ->
            if (prefs.contains(KEY_PARAGRAPH_COUNT_PREFIX + bookId)) {
                prefs.getInt(KEY_PARAGRAPH_COUNT_PREFIX + bookId, 0).takeIf { it > 0 }
            } else {
                null
            }
        }

    fun saveParagraphCount(
        context: Context,
        bookId: String,
        count: Int,
    ) {
        if (count <= 0) return
        context.sharedPrefs().edit {
            putInt(KEY_PARAGRAPH_COUNT_PREFIX + bookId, count)
        }
    }

    /** 書籍に紐づく保存データ（読書位置・段落総数）を消す。ライブラリからの削除時に使う。 */
    fun removeBookData(
        context: Context,
        bookId: String,
    ) {
        context.sharedPrefs().edit {
            remove(KEY_POSITION_PREFIX + bookId)
            remove(KEY_PARAGRAPH_COUNT_PREFIX + bookId)
        }
    }

    /**
     * [uri] の EPUB を読み、spine 順の章を返す。
     * ブロッキングする処理なのでバックグラウンドで呼ぶこと。
     */
    fun load(
        context: Context,
        uri: Uri,
    ): Book {
        val bytes =
            context.contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_EPUB_BYTES) throw ParseException("EPUB is too large")
                    out.write(buffer, 0, read)
                }
                out.toByteArray()
            } ?: throw ParseException("cannot open EPUB")

        return parse(bytes)
    }

    /**
     * EPUB のバイト列を解釈し、spine 順の章を返す。
     * ブロッキングする処理なのでバックグラウンドで呼ぶこと。
     */
    fun parse(bytes: ByteArray): Book {
        // 書籍 ID は内容ハッシュ（同じファイルなら URI が変わっても同じ本として扱う）
        val bookId =
            MessageDigest
                .getInstance("SHA-256")
                .digest(bytes)
                .joinToString("") { "%02x".format(it) }
                .take(24)

        val entries = readTextEntries(bytes)
        if (entries.containsKey("META-INF/encryption.xml")) throw DrmException()

        val container =
            entries["META-INF/container.xml"]
                ?: throw ParseException("META-INF/container.xml not found")
        val opfPath =
            attr(Regex("""<rootfile\b[^>]*>""").find(container)?.value ?: "", "full-path")
                ?: throw ParseException("rootfile not found in container.xml")
        val opf = entries[opfPath] ?: throw ParseException("OPF not found: $opfPath")
        val opfDir = opfPath.substringBeforeLast('/', "")

        val title =
            Regex("""<dc:title[^>]*>(.*?)</dc:title>""", RegexOption.DOT_MATCHES_ALL)
                .find(opf)
                ?.groupValues
                ?.get(1)
                ?.let { unescapeXml(it.trim()) }
                .orEmpty()

        // manifest: id -> (href, media-type)
        val manifest = mutableMapOf<String, Pair<String, String>>()
        Regex("""<item\b[^>]*>""").findAll(opf).forEach { match ->
            val tag = match.value
            val id = attr(tag, "id") ?: return@forEach
            val href = attr(tag, "href") ?: return@forEach
            val mediaType = attr(tag, "media-type") ?: ""
            manifest[id] = href to mediaType
        }

        // spine: 表示順の idref（linear="no" は読み流しの対象外）
        val chapters = mutableListOf<String>()
        Regex("""<itemref\b[^>]*>""").findAll(opf).forEach { match ->
            val tag = match.value
            if (attr(tag, "linear") == "no") return@forEach
            val idref = attr(tag, "idref") ?: return@forEach
            val (href, mediaType) = manifest[idref] ?: return@forEach
            if (mediaType != "application/xhtml+xml") return@forEach
            val path = resolvePath(opfDir, percentDecode(href.substringBefore('#')))
            val chapter = entries[path] ?: return@forEach
            chapters.add(chapter)
        }
        if (chapters.isEmpty()) throw ParseException("no readable chapters in spine")
        return Book(bookId = bookId, title = title, chapters = chapters)
    }

    /** ZIP からテキスト系エントリだけを読み出す（バイナリは読み飛ばす）。 */
    private fun readTextEntries(bytes: ByteArray): Map<String, String> {
        val entries = mutableMapOf<String, String>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                val name = entry.name.removePrefix("./")
                val isText =
                    name == "META-INF/container.xml" ||
                        name == "META-INF/encryption.xml" ||
                        name.endsWith(".opf", ignoreCase = true) ||
                        name.endsWith(".xhtml", ignoreCase = true) ||
                        name.endsWith(".html", ignoreCase = true) ||
                        name.endsWith(".htm", ignoreCase = true) ||
                        name.endsWith(".xml", ignoreCase = true)
                if (isText && !entry.isDirectory) {
                    entries[name] = zip.readBytes().toString(Charsets.UTF_8)
                }
            }
        }
        return entries
    }

    private fun attr(
        tag: String,
        name: String,
    ): String? =
        Regex("""\b${Regex.escape(name)}\s*=\s*"([^"]*)"""").find(tag)?.groupValues?.get(1)
            ?: Regex("""\b${Regex.escape(name)}\s*=\s*'([^']*)'""").find(tag)?.groupValues?.get(1)

    /** OPF のあるディレクトリを起点に href を解決し、"." / ".." を畳む。 */
    private fun resolvePath(
        baseDir: String,
        href: String,
    ): String {
        val joined =
            when {
                href.startsWith("/") -> href.removePrefix("/")
                baseDir.isEmpty() -> href
                else -> "$baseDir/$href"
            }
        val parts = mutableListOf<String>()
        joined.split('/').forEach { part ->
            when (part) {
                "", "." -> Unit
                ".." -> if (parts.isNotEmpty()) parts.removeAt(parts.lastIndex)
                else -> parts.add(part)
            }
        }
        return parts.joinToString("/")
    }

    /** %XX を UTF-8 バイトとして復号する（'+' はそのまま残す）。 */
    private fun percentDecode(value: String): String {
        if (!value.contains('%')) return value
        val bytes = ByteArrayOutputStream()
        var i = 0
        while (i < value.length) {
            val c = value[i]
            if (c == '%' && i + 2 < value.length) {
                val hex = value.substring(i + 1, i + 3)
                val byte = hex.toIntOrNull(16)
                if (byte != null) {
                    bytes.write(byte)
                    i += 3
                    continue
                }
            }
            bytes.write(c.toString().toByteArray(Charsets.UTF_8))
            i++
        }
        return bytes.toByteArray().toString(Charsets.UTF_8)
    }

    private fun unescapeXml(value: String): String =
        value
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace(Regex("""&#(\d+);""")) { it.groupValues[1].toInt().toChar().toString() }
            .replace("&amp;", "&")
}
