// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.verticalreader

import android.view.LayoutInflater
import android.view.ViewGroup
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
        binding.epubBookLayout.setOnClickListener { onBookSelected(book) }
        binding.epubBookLayout.setOnLongClickListener {
            onBookContextRequested(book)
            true
        }
    }

    private fun detailText(
        binding: ItemEpubBookBinding,
        book: EpubLibrary.LibraryBook,
    ): String {
        val context = binding.root.context
        val total = book.paragraphCount
        return when {
            total != null ->
                context.getString(R.string.vertical_typeset_epub_position, book.position + 1, total)
            book.position > 0 ->
                context.getString(R.string.vertical_typeset_epub_position_no_total, book.position + 1)
            else -> context.getString(R.string.vertical_typeset_epub_kind)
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
    }
}
