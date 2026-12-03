// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.core.content.edit
import com.ichi2.anki.common.preferences.sharedPrefs
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * トップ画面（デッキリスト）に並べる EPUB ライブラリ（フォーク独自機能）。
 *
 * インポートした EPUB はアプリ内ストレージ（filesDir/epub_library/）へ
 * コピーして保持し、ファイル名は書籍 ID（内容の SHA-256 先頭24桁）にする。
 * 書名などのメタデータと読書位置はデフォルト SharedPreferences に持ち、
 * Anki のコレクションやスケジューラには一切触れない。
 */
object EpubLibrary {
    data class LibraryBook(
        val bookId: String,
        /** 表示名（dc:title。なければ元のファイル名）。 */
        val title: String,
        /** 著者（dc:creator）。なければ空文字。 */
        val creator: String = "",
        /** インポート元のファイル名。 */
        val fileName: String,
        /** 保存済みの読書位置（段落インデックス、0始まり）。 */
        val position: Int,
        /** 段落総数（読書を開始して抽出が終わるまで不明なため null あり）。 */
        val paragraphCount: Int?,
    )

    private const val DIR_NAME = "epub_library"
    private const val KEY_TITLE_PREFIX = "epubLibraryTitle:"
    private const val KEY_CREATOR_PREFIX = "epubLibraryCreator:"
    private const val KEY_FILE_NAME_PREFIX = "epubLibraryFileName:"
    private const val KEY_IMPORTED_AT_PREFIX = "epubLibraryImportedAt:"
    private const val MAX_IMPORT_BYTES = 300L * 1024 * 1024

    fun booksDir(context: Context): File = File(context.filesDir, DIR_NAME)

    fun fileFor(
        context: Context,
        bookId: String,
    ): File = File(booksDir(context), "$bookId.epub")

    /** ライブラリに登録済みの表示名（無ければ null）。読み込み中表示用。 */
    fun titleFor(
        context: Context,
        bookId: String,
    ): String? = context.sharedPrefs().getString(KEY_TITLE_PREFIX + bookId, null)

    /** 表紙画像の保存先（インポート時に EPUB から取り出して置く）。 */
    fun coverFileFor(
        context: Context,
        bookId: String,
    ): File = File(booksDir(context), "$bookId.cover")

    /** ライブラリにある本を、最近インポートした順に返す。 */
    fun listBooks(context: Context): List<LibraryBook> {
        val dir = booksDir(context)
        val files =
            runCatching {
                dir.listFiles { file -> file.isFile && file.extension.equals("epub", ignoreCase = true) }
            }.getOrNull() ?: return emptyList()
        val prefs = context.sharedPrefs()
        return files
            .mapNotNull { file ->
                // 1冊分のメタデータが壊れていても（型の合わない保存値など）、
                // その本を読み飛ばすだけで一覧全体は生かす。
                runCatching {
                    val bookId = file.nameWithoutExtension
                    LibraryBook(
                        bookId = bookId,
                        title = prefs.getString(KEY_TITLE_PREFIX + bookId, null) ?: file.name,
                        creator = prefs.getString(KEY_CREATOR_PREFIX + bookId, null) ?: "",
                        fileName = prefs.getString(KEY_FILE_NAME_PREFIX + bookId, null) ?: file.name,
                        position = EpubReader.savedPosition(context, bookId),
                        paragraphCount = EpubReader.paragraphCount(context, bookId),
                    ) to prefs.getLong(KEY_IMPORTED_AT_PREFIX + bookId, file.lastModified())
                }.getOrNull()
            }.sortedByDescending { it.second }
            .map { it.first }
    }

    /**
     * [uri] の EPUB を検証し、アプリ内ストレージへコピーしてライブラリに登録する。
     * 検証（DRM・構造）は [EpubReader.parse] に委ね、失敗時はその例外をそのまま投げる。
     * 同じ内容の本が既にある場合はコピーし直さず、メタデータだけ更新する。
     * ブロッキングする処理なのでバックグラウンドで呼ぶこと。
     */
    fun importBook(
        context: Context,
        uri: Uri,
    ): LibraryBook {
        val bytes =
            context.contentResolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_IMPORT_BYTES) throw EpubReader.ParseException("EPUB is too large")
                    out.write(buffer, 0, read)
                }
                out.toByteArray()
            } ?: throw EpubReader.ParseException("cannot open EPUB")

        val book = EpubReader.parse(bytes)
        val dir = booksDir(context)
        if (!dir.exists()) dir.mkdirs()
        val target = fileFor(context, book.bookId)
        if (!target.exists()) {
            target.writeBytes(bytes)
        }
        val fileName = queryDisplayName(context, uri) ?: uri.lastPathSegment ?: target.name
        val title = book.title.ifBlank { fileName }
        context.sharedPrefs().edit {
            putString(KEY_TITLE_PREFIX + book.bookId, title)
            putString(KEY_CREATOR_PREFIX + book.bookId, book.creator)
            putString(KEY_FILE_NAME_PREFIX + book.bookId, fileName)
            putLong(KEY_IMPORTED_AT_PREFIX + book.bookId, System.currentTimeMillis())
        }
        // 表紙はサムネイル用にファイルとして取り出しておく
        // （data URI のまま SharedPreferences には入れない）
        val coverDataUri = book.coverDataUri
        if (coverDataUri != null) {
            runCatching {
                val base64 = coverDataUri.substringAfter(',', "")
                if (base64.isNotEmpty()) {
                    coverFileFor(context, book.bookId)
                        .writeBytes(Base64.decode(base64, Base64.DEFAULT))
                }
            }
        }
        return LibraryBook(
            bookId = book.bookId,
            title = title,
            creator = book.creator,
            fileName = fileName,
            position = EpubReader.savedPosition(context, book.bookId),
            paragraphCount = EpubReader.paragraphCount(context, book.bookId),
        )
    }

    /** ライブラリから本を外す（アプリ内コピーと保存データを削除する）。 */
    fun removeBook(
        context: Context,
        bookId: String,
    ) {
        fileFor(context, bookId).delete()
        coverFileFor(context, bookId).delete()
        context.sharedPrefs().edit {
            remove(KEY_TITLE_PREFIX + bookId)
            remove(KEY_CREATOR_PREFIX + bookId)
            remove(KEY_FILE_NAME_PREFIX + bookId)
            remove(KEY_IMPORTED_AT_PREFIX + bookId)
        }
        EpubReader.removeBookData(context, bookId)
    }

    private fun queryDisplayName(
        context: Context,
        uri: Uri,
    ): String? =
        runCatching {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    cursor.getString(0)?.takeIf { it.isNotBlank() }
                } else {
                    null
                }
            }
        }.getOrNull()
}
