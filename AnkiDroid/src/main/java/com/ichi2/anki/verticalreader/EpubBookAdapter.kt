// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.view.LayoutInflater
import android.view.ViewGroup
import android.widget.ImageView
import androidx.recyclerview.widget.RecyclerView
import com.ichi2.anki.R
import com.ichi2.anki.databinding.ItemEpubBookBinding
import com.ichi2.anki.databinding.ItemEpubHeaderBinding

/**
 * デッキリストの末尾に EPUB ライブラリを並べるためのアダプタ（フォーク独自機能）。
 *
 * [com.ichi2.anki.widgets.DeckAdapter] と ConcatAdapter で連結して使う。
 * 本があるときだけ先頭にセクション見出し（EPUB）を1行出す。
 *
 * @param onBookSelected 本をタップしたとき
 * @param onBookContextRequested 本を長押ししたとき（削除などの操作用）
 */
class EpubBookAdapter(
    private val onBookSelected: (EpubLibrary.LibraryBook) -> Unit,
    private val onBookContextRequested: (EpubLibrary.LibraryBook) -> Unit,
) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
    private var books: List<EpubLibrary.LibraryBook> = emptyList()

    fun submit(books: List<EpubLibrary.LibraryBook>) {
        this.books = books
        notifyDataSetChanged()
    }

    override fun getItemCount(): Int = if (books.isEmpty()) 0 else books.size + 1

    override fun getItemViewType(position: Int): Int = if (position == 0) VIEW_TYPE_HEADER else VIEW_TYPE_BOOK

    override fun onCreateViewHolder(
        parent: ViewGroup,
        viewType: Int,
    ): RecyclerView.ViewHolder {
        val inflater = LayoutInflater.from(parent.context)
        return if (viewType == VIEW_TYPE_HEADER) {
            HeaderViewHolder(ItemEpubHeaderBinding.inflate(inflater, parent, false))
        } else {
            BookViewHolder(ItemEpubBookBinding.inflate(inflater, parent, false))
        }
    }

    override fun onBindViewHolder(
        holder: RecyclerView.ViewHolder,
        position: Int,
    ) {
        if (holder !is BookViewHolder) return
        val book = books[position - 1]
        val binding = holder.binding
        binding.epubBookTitle.text = book.title
        binding.epubBookDetail.text = detailText(binding, book)
        bindCover(binding, book)
        binding.epubBookLayout.setOnClickListener { onBookSelected(book) }
        binding.epubBookLayout.setOnLongClickListener {
            onBookContextRequested(book)
            true
        }
    }

    /** 表紙があればサムネイル、無ければ本のアイコンを出す。 */
    private fun bindCover(
        binding: ItemEpubBookBinding,
        book: EpubLibrary.LibraryBook,
    ) {
        val coverFile = EpubLibrary.coverFileFor(binding.root.context, book.bookId)
        val bitmap =
            if (coverFile.exists()) {
                runCatching { decodeSampledBitmap(coverFile.path, COVER_THUMB_PX) }.getOrNull()
            } else {
                null
            }
        if (bitmap != null) {
            binding.epubBookIcon.scaleType = ImageView.ScaleType.CENTER_CROP
            binding.epubBookIcon.setImageBitmap(bitmap)
        } else {
            binding.epubBookIcon.scaleType = ImageView.ScaleType.CENTER_INSIDE
            binding.epubBookIcon.setImageResource(R.drawable.ic_manual_black_24dp)
        }
    }

    private fun detailText(
        binding: ItemEpubBookBinding,
        book: EpubLibrary.LibraryBook,
    ): String {
        val context = binding.root.context
        val total = book.paragraphCount
        val positionText =
            when {
                total != null ->
                    context.getString(R.string.vertical_typeset_epub_position, book.position + 1, total)
                book.position > 0 ->
                    context.getString(R.string.vertical_typeset_epub_position_no_total, book.position + 1)
                else -> context.getString(R.string.vertical_typeset_epub_kind)
            }
        return if (book.creator.isNotBlank()) {
            "${book.creator} ・ $positionText"
        } else {
            positionText
        }
    }

    class HeaderViewHolder(
        binding: ItemEpubHeaderBinding,
    ) : RecyclerView.ViewHolder(binding.root)

    class BookViewHolder(
        val binding: ItemEpubBookBinding,
    ) : RecyclerView.ViewHolder(binding.root)

    private companion object {
        const val VIEW_TYPE_HEADER = 0
        const val VIEW_TYPE_BOOK = 1
        const val COVER_THUMB_PX = 160

        /** 表紙ファイルをサムネイル用に間引いて読み込む。 */
        fun decodeSampledBitmap(
            path: String,
            reqSize: Int,
        ): Bitmap? {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(path, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (bounds.outWidth / sample > reqSize || bounds.outHeight / sample > reqSize) {
                sample *= 2
            }
            val options = BitmapFactory.Options().apply { inSampleSize = sample }
            return BitmapFactory.decodeFile(path, options)
        }
    }
}
