// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.content.Context
import android.net.Uri
import android.util.Base64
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
 * 画像は manifest の画像メディアタイプのものを data URI 化して一緒に渡し、スクリプト側が
 * 章ファイルのパスを起点に参照を解決して本文中の位置へ配置する。
 *
 * - 本文が暗号化された EPUB は開かない。ただし encryption.xml が
 *   あっても、暗号化対象がフォントのみ（フォント難読化）の本は本文が
 *   平文なので開ける（中身を精査して判定する）
 * - 読書位置は書籍 ID（ファイル内容のハッシュ）ごとに
 *   デフォルト SharedPreferences へ保存する。Anki のコレクションや
 *   スケジューラには一切触れない。
 */
object EpubReader {
    data class Book(
        val bookId: String,
        val title: String,
        val chapters: List<String>,
        /** [chapters] と同じ順の、EPUB 内での章ファイルのパス（画像参照の解決用）。 */
        val chapterPaths: List<String> = emptyList(),
        /** EPUB 内の画像パス -> data URI。本文中の画像配置用。 */
        val images: Map<String, String> = emptyMap(),
        /** 著者（dc:creator の先頭）。なければ空文字。 */
        val creator: String = "",
        /** 目次（nav / NCX）の項目。 */
        val toc: List<TocEntry> = emptyList(),
        /** 表紙画像の data URI。なければ null。 */
        val coverDataUri: String? = null,
        /**
         * 本ごとの組版の向き指定（"vertical" / "horizontal"）。
         * spine の page-progression-direction 由来（rtl→縦書き）。
         * 指定が無ければ null（全体設定に従う）。
         */
        val direction: String? = null,
        /** 書籍 CSS（外部スタイルシートの本文、マニフェスト順）。 */
        val stylesheets: List<String> = emptyList(),
    )

    data class TocEntry(
        val label: String,
        /** 対象章のインデックス（[Book.chapters] 基準）。特定できなければ -1。 */
        val chapterIndex: Int,
        /** リンク先のフラグメント（# の後ろ）。なければ空文字。 */
        val fragment: String,
        /** 目次の階層（0 = 最上位。nav のリスト入れ子／NCX の navPoint 入れ子から数える）。 */
        val level: Int = 0,
    )

    /** DRM で保護された EPUB。 */
    class DrmException : Exception("EPUB is DRM protected")

    /** 構造を解釈できない EPUB。 */
    class ParseException(
        message: String,
    ) : Exception(message)

    private const val KEY_POSITION_PREFIX = "epubReaderPosition:"
    private const val KEY_PARAGRAPH_COUNT_PREFIX = "epubReaderParagraphCount:"
    private const val KEY_DIRECTION_PREFIX = "epubReaderDirection:"
    private const val MAX_EPUB_BYTES = 300L * 1024 * 1024

    /** 1枚の画像の上限。これを超える画像は取り込まない（その画像だけ欠落する）。 */
    private const val MAX_IMAGE_BYTES = 10 * 1024 * 1024

    private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "gif", "webp", "svg")

    private val FONT_EXTENSIONS = setOf("ttf", "otf", "woff", "woff2")

    /**
     * META-INF/encryption.xml を精査する。暗号化対象がフォントのみの本
     * （日本語の商業 EPUB に多いフォント難読化だけの本）は本文が平文
     * なのでそのまま開く。本文などフォント以外のリソースが暗号化対象
     * に含まれていたら [DrmException] を投げる。当リーダーは同梱
     * フォントで組版するため、難読化された埋め込みフォント自体は
     * 使わず無視してよい。暗号化対象の URI は OPF のあるディレクトリ
     * 基準とルート基準の両方で解決を試す。
     */
    private fun checkEncryption(
        encryptionXml: String,
        manifest: Map<String, Pair<String, String>>,
        opfDir: String,
    ) {
        val uris =
            Regex("""<CipherReference\b[^>]*>""")
                .findAll(encryptionXml)
                .mapNotNull { attr(it.value, "URI") }
                .toList()
        if (uris.isEmpty()) return
        val mediaTypeByPath = mutableMapOf<String, String>()
        manifest.values.forEach { (href, mediaType) ->
            mediaTypeByPath[resolvePath(opfDir, percentDecode(href.substringBefore('#')))] = mediaType
        }
        val allFonts =
            uris.all { uri ->
                val decoded = percentDecode(uri.substringBefore('#')).replace('\\', '/')
                listOf(resolvePath(opfDir, decoded), resolvePath("", decoded))
                    .any { path -> isFontResource(path, mediaTypeByPath[path]) }
            }
        if (!allFonts) throw DrmException()
    }

    /** そのパス／メディアタイプのリソースがフォントかどうか。 */
    private fun isFontResource(
        path: String,
        mediaType: String?,
    ): Boolean {
        if (mediaType != null &&
            (mediaType.startsWith("font/") ||
                mediaType.startsWith("application/font") ||
                mediaType == "application/x-font-ttf" ||
                mediaType == "application/x-font-otf" ||
                mediaType == "application/vnd.ms-opentype")
        ) {
            return true
        }
        return path.substringAfterLast('.', "").lowercase() in FONT_EXTENSIONS
    }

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

    /**
     * その本についてユーザーが選んだ向き（"vertical" / "horizontal"）。
     * 本自体の向き指定とは別の設定として保持し、無ければ null。
     */
    fun savedDirection(
        context: Context,
        bookId: String,
    ): String? =
        context.sharedPrefs().getString(KEY_DIRECTION_PREFIX + bookId, null)
            ?.takeIf { it == "vertical" || it == "horizontal" }

    /** その本の向きのユーザー選択を保存する（null で選択を消す）。 */
    fun saveDirection(
        context: Context,
        bookId: String,
        direction: String?,
    ) {
        context.sharedPrefs().edit {
            if (direction == "vertical" || direction == "horizontal") {
                putString(KEY_DIRECTION_PREFIX + bookId, direction)
            } else {
                remove(KEY_DIRECTION_PREFIX + bookId)
            }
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
            remove(KEY_DIRECTION_PREFIX + bookId)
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

        val container =
            entries["META-INF/container.xml"]
                ?: throw ParseException("META-INF/container.xml not found")
        val rawOpfPath =
            attr(Regex("""<rootfile\b[^>]*>""").find(container)?.value ?: "", "full-path")
                ?: throw ParseException("rootfile not found in container.xml")
        // href 側の解決と対称にする：full-path にも percentDecode と
        // パスの正規化（区切り・"." / ".." の畳み込み）を適用する
        val opfPath = resolvePath("", percentDecode(rawOpfPath.replace('\\', '/')))
        val opf = entries[opfPath] ?: throw ParseException("OPF not found: $opfPath")
        val opfDir = opfPath.substringBeforeLast('/', "")

        val title =
            Regex("""<dc:title[^>]*>(.*?)</dc:title>""", RegexOption.DOT_MATCHES_ALL)
                .find(opf)
                ?.groupValues
                ?.get(1)
                ?.let { unescapeXml(it.trim()) }
                .orEmpty()

        // manifest: id -> (href, media-type)。properties は別に控える
        // （nav 文書と表紙画像の特定に使う）。
        val manifest = mutableMapOf<String, Pair<String, String>>()
        val manifestProperties = mutableMapOf<String, String>()
        Regex("""<item\b[^>]*>""").findAll(opf).forEach { match ->
            val tag = match.value
            val id = attr(tag, "id") ?: return@forEach
            val href = attr(tag, "href") ?: return@forEach
            val mediaType = attr(tag, "media-type") ?: ""
            manifest[id] = href to mediaType
            manifestProperties[id] = attr(tag, "properties") ?: ""
        }

        // 暗号化の精査：encryption.xml があっても、暗号化対象が
        // フォントのみなら本文は平文なので開ける（本文が対象なら DRM）
        entries["META-INF/encryption.xml"]?.let { encryptionXml ->
            checkEncryption(encryptionXml, manifest, opfDir)
        }

        val creator =
            Regex("""<dc:creator[^>]*>(.*?)</dc:creator>""", RegexOption.DOT_MATCHES_ALL)
                .find(opf)
                ?.groupValues
                ?.get(1)
                ?.let { unescapeXml(it.trim()) }
                .orEmpty()

        // spine の属性（向き指定と NCX の参照）
        val spineTag = Regex("""<spine\b[^>]*>""").find(opf)?.value ?: ""
        val direction =
            when (attr(spineTag, "page-progression-direction")) {
                "rtl" -> "vertical"
                "ltr" -> "horizontal"
                else -> null
            }

        // spine: 表示順の idref（linear="no" は読み流しの対象外）
        val chapters = mutableListOf<String>()
        val chapterPaths = mutableListOf<String>()
        Regex("""<itemref\b[^>]*>""").findAll(opf).forEach { match ->
            val tag = match.value
            if (attr(tag, "linear") == "no") return@forEach
            val idref = attr(tag, "idref") ?: return@forEach
            val (href, mediaType) = manifest[idref] ?: return@forEach
            // 宣言の緩い本（text/html）も章として受理する
            if (mediaType != "application/xhtml+xml" && mediaType != "text/html") return@forEach
            val path = resolvePath(opfDir, percentDecode(href.substringBefore('#')))
            val chapter = entries[path] ?: return@forEach
            chapters.add(chapter)
            chapterPaths.add(path)
        }
        if (chapters.isEmpty()) throw ParseException("no readable chapters in spine")

        // 画像：manifest のパス -> メディアタイプを引き、ZIP 内の画像
        // エントリを data URI 化する。manifest 未掲載の画像エントリも
        // 拡張子からメディアタイプを推定して拾う（参照解決はスクリプト側）。
        val mediaTypeByPath = mutableMapOf<String, String>()
        manifest.values.forEach { (href, mediaType) ->
            if (mediaType.startsWith("image/")) {
                mediaTypeByPath[resolvePath(opfDir, percentDecode(href.substringBefore('#')))] = mediaType
            }
        }
        val images = mutableMapOf<String, String>()
        readImageEntries(bytes).forEach { (path, data) ->
            val mediaType = mediaTypeByPath[path] ?: mediaTypeForExtension(path) ?: return@forEach
            images[path] = "data:$mediaType;base64," + Base64.encodeToString(data, Base64.NO_WRAP)
        }

        // 書籍 CSS（スクリプト側の簡易解釈へ渡す）
        val stylesheets =
            manifest.values
                .filter { (_, mediaType) -> mediaType == "text/css" }
                .mapNotNull { (href, _) ->
                    entries[resolvePath(opfDir, percentDecode(href.substringBefore('#')))]
                }

        // 表紙：EPUB 3 は properties の cover-image、EPUB 2 は
        // <meta name="cover"> が指す manifest 項目。
        val coverItemId =
            manifest.keys.firstOrNull { id ->
                manifestProperties[id]?.split(Regex("\\s+"))?.contains("cover-image") == true
            }
        val coverMetaId =
            Regex("""<meta\b[^>]*\bname="cover"[^>]*\bcontent="([^"]+)"""").find(opf)?.groupValues?.get(1)
                ?: Regex("""<meta\b[^>]*\bcontent="([^"]+)"[^>]*\bname="cover"""").find(opf)?.groupValues?.get(1)
        val coverPath =
            (coverItemId?.let { manifest[it] } ?: coverMetaId?.let { manifest[it] })
                ?.let { (href, _) -> resolvePath(opfDir, percentDecode(href.substringBefore('#'))) }
        val coverDataUri = coverPath?.let { images[it] }

        val toc = parseToc(manifest, manifestProperties, entries, opfDir, chapterPaths, spineTag)

        return Book(
            bookId = bookId,
            title = title,
            chapters = chapters,
            chapterPaths = chapterPaths,
            images = images,
            creator = creator,
            toc = toc,
            coverDataUri = coverDataUri,
            direction = direction,
            stylesheets = stylesheets,
        )
    }

    /**
     * 目次を取り出す。EPUB 3 は nav 文書の toc ナビゲーション、
     * EPUB 2 は spine の toc 属性が指す NCX の navMap を読む。
     * 章インデックスは [chapterPaths] と突き合わせて解決する
     * （spine に無いファイルへのリンクは -1 になる）。
     * 階層（level）は nav のリスト入れ子／NCX の navPoint 入れ子から数える。
     */
    private fun parseToc(
        manifest: Map<String, Pair<String, String>>,
        manifestProperties: Map<String, String>,
        entries: Map<String, String>,
        opfDir: String,
        chapterPaths: List<String>,
        spineTag: String,
    ): List<TocEntry> {
        fun resolveChapter(
            fromDir: String,
            href: String,
        ): Pair<Int, String> {
            val pathPart = href.substringBefore('#')
            val fragment = href.substringAfter('#', "")
            val chapterIndex =
                if (pathPart.isEmpty()) {
                    -1
                } else {
                    chapterPaths.indexOf(resolvePath(fromDir, percentDecode(pathPart)))
                }
            return chapterIndex to fragment
        }

        // EPUB 3: nav 文書
        val navId =
            manifest.keys.firstOrNull { id ->
                manifestProperties[id]?.split(Regex("\\s+"))?.contains("nav") == true
            }
        val navHref = navId?.let { manifest[it]?.first }
        if (navHref != null) {
            val navPath = resolvePath(opfDir, percentDecode(navHref.substringBefore('#')))
            val navText = entries[navPath]
            if (navText != null) {
                val navDir = navPath.substringBeforeLast('/', "")
                val tocPos = navText.indexOf("epub:type=\"toc\"")
                val scope = if (tocPos >= 0) navText.substring(tocPos) else navText
                val result = mutableListOf<TocEntry>()
                // リスト（ol/ul）の入れ子を数えながらリンクを走査し、階層を求める
                var listDepth = 0
                Regex(
                    """</?(?:ol|ul)\b[^>]*>|<a\b[^>]*href="([^"]+)"[^>]*>(.*?)</a>""",
                    RegexOption.DOT_MATCHES_ALL,
                ).findAll(scope).forEach { match ->
                    val token = match.value
                    when {
                        token.startsWith("<a") -> {
                            val label =
                                unescapeXml(match.groupValues[2].replace(Regex("<[^>]+>"), ""))
                                    .replace(Regex("\\s+"), " ")
                                    .trim()
                            if (label.isEmpty()) return@forEach
                            val (chapterIndex, fragment) = resolveChapter(navDir, match.groupValues[1])
                            result.add(
                                TocEntry(label, chapterIndex, fragment, level = maxOf(0, listDepth - 1)),
                            )
                        }
                        token.startsWith("</") -> listDepth = maxOf(0, listDepth - 1)
                        else -> listDepth++
                    }
                }
                if (result.isNotEmpty()) return result
            }
        }

        // EPUB 2: NCX（navMap の範囲だけを、ラベルとリンク先の出現順で対応づける）
        val ncxId = attr(spineTag, "toc") ?: return emptyList()
        val ncxHref = manifest[ncxId]?.first ?: return emptyList()
        val ncxPath = resolvePath(opfDir, percentDecode(ncxHref.substringBefore('#')))
        val ncxText = entries[ncxPath] ?: return emptyList()
        val navMapPos = ncxText.indexOf("<navMap")
        val scope = if (navMapPos >= 0) ncxText.substring(navMapPos) else ncxText
        // navMap の範囲だけを見る（後続の pageList 等を目次に含めない）
        val navMapEnd = scope.indexOf("</navMap>")
        val navMapScope = if (navMapEnd >= 0) scope.substring(0, navMapEnd) else scope
        val ncxDir = ncxPath.substringBeforeLast('/', "")
        val result = mutableListOf<TocEntry>()
        // navPoint の入れ子を数えながら、ラベル（<text>）とリンク先
        // （<content src>）を文書順に対応づけ、階層も求める
        var navPointDepth = 0
        var pendingLabel: String? = null
        var pendingLevel = 0
        Regex(
            """<navPoint\b[^>]*>|</navPoint\s*>|<text>(.*?)</text>|<content\b[^>]*src="([^"]+)"""",
            RegexOption.DOT_MATCHES_ALL,
        ).findAll(navMapScope).forEach { match ->
            val token = match.value
            when {
                token.startsWith("</navPoint") -> navPointDepth = maxOf(0, navPointDepth - 1)
                token.startsWith("<navPoint") -> navPointDepth++
                token.startsWith("<text>") -> {
                    pendingLabel =
                        unescapeXml(match.groupValues[1]).replace(Regex("\\s+"), " ").trim()
                    pendingLevel = maxOf(0, navPointDepth - 1)
                }
                token.startsWith("<content") -> {
                    val label = pendingLabel
                    if (!label.isNullOrEmpty()) {
                        val (chapterIndex, fragment) = resolveChapter(ncxDir, match.groupValues[2])
                        result.add(TocEntry(label, chapterIndex, fragment, pendingLevel))
                    }
                    pendingLabel = null
                }
            }
        }
        return result
    }

    /** ZIP からテキスト系エントリだけを読み出す（バイナリは読み飛ばす）。 */
    private fun readTextEntries(bytes: ByteArray): Map<String, String> {
        val entries = mutableMapOf<String, String>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                val name = entry.name.replace('\\', '/').removePrefix("./")
                val isText =
                    name == "META-INF/container.xml" ||
                        name == "META-INF/encryption.xml" ||
                        name.endsWith(".opf", ignoreCase = true) ||
                        name.endsWith(".css", ignoreCase = true) ||
                        name.endsWith(".ncx", ignoreCase = true) ||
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

    /**
     * ZIP から画像エントリだけを読み出す（パス -> バイト列）。
     * [MAX_IMAGE_BYTES] を超える画像は読み飛ばす（その画像だけが欠落し、
     * 本文の読み込みは続行できる）。
     */
    private fun readImageEntries(bytes: ByteArray): Map<String, ByteArray> {
        val images = mutableMapOf<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                val name = entry.name.replace('\\', '/').removePrefix("./")
                val extension = name.substringAfterLast('.', "").lowercase()
                if (!entry.isDirectory && extension in IMAGE_EXTENSIONS) {
                    val data = zip.readBytes()
                    if (data.size <= MAX_IMAGE_BYTES) {
                        images[name] = data
                    }
                }
            }
        }
        return images
    }

    private fun mediaTypeForExtension(path: String): String? =
        when (path.substringAfterLast('.', "").lowercase()) {
            "jpg", "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "svg" -> "image/svg+xml"
            else -> null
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
        // Windows 系ツールで作られた本のバックスラッシュ区切りも受ける
        val cleanHref = href.replace('\\', '/')
        val joined =
            when {
                cleanHref.startsWith("/") -> cleanHref.removePrefix("/")
                baseDir.isEmpty() -> cleanHref
                else -> "$baseDir/$cleanHref"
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
