// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.ui.windows.reviewer

import android.graphics.Typeface
import android.util.TypedValue
import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.R as MaterialR
import com.google.android.material.color.MaterialColors
import com.ichi2.anki.databinding.ItemEpubTocBinding
import com.ichi2.anki.verticalreader.EpubReader

/**
 * EPUB 目次画面の一覧アダプタ（フォーク独自機能）。
 *
 * 各行に章タイトルを出し、階層（[EpubReader.TocEntry.level]）ぶんだけ
 * インデントする。今読んでいる段落に対応する項目（[currentIndex]）は
 * 太字＋背景色でハイライトする。
 *
 * @param onEntrySelected 章の行をタップしたとき
 */
class EpubTocAdapter(
    private val entries: List<EpubReader.TocEntry>,
    private val onEntrySelected: (EpubReader.TocEntry) -> Unit,
) : RecyclerView.Adapter<EpubTocAdapter.ViewHolder>() {
    /** 今読んでいる段落に対応する目次項目の位置。-1 は「対応する項目なし」。 */
    var currentIndex: Int = -1
        set(value) {
            if (field == value) return
            field = value
            notifyDataSetChanged()
        }

    override fun getItemCount(): Int = entries.size

    override fun onCreateViewHolder(
        parent: ViewGroup,
        viewType: Int,
    ): ViewHolder =
        ViewHolder(
            ItemEpubTocBinding.inflate(LayoutInflater.from(parent.context), parent, false),
        )

    override fun onBindViewHolder(
        holder: ViewHolder,
        position: Int,
    ) {
        val entry = entries[position]
        val label = holder.binding.epubTocLabel
        label.text = entry.label
        // 階層ぶんだけ左インデントを足す（上下・右のパディングはレイアウトの値を保つ）
        val density = label.resources.displayMetrics.density
        val indentPx =
            ((BASE_INDENT_DP + entry.level.coerceAtLeast(0) * LEVEL_INDENT_DP) * density).toInt()
        label.setPaddingRelative(indentPx, label.paddingTop, label.paddingEnd, label.paddingBottom)
        val current = position == currentIndex
        label.setTypeface(null, if (current) Typeface.BOLD else Typeface.NORMAL)
        if (current) {
            label.setBackgroundColor(
                MaterialColors.getColor(label, MaterialR.attr.colorSurfaceVariant),
            )
        } else {
            val out = TypedValue()
            label.context.theme
                .resolveAttribute(android.R.attr.selectableItemBackground, out, true)
            label.setBackgroundResource(out.resourceId)
        }
        label.setOnClickListener { onEntrySelected(entry) }
    }

    class ViewHolder(
        val binding: ItemEpubTocBinding,
    ) : RecyclerView.ViewHolder(binding.root)

    private companion object {
        const val BASE_INDENT_DP = 16
        const val LEVEL_INDENT_DP = 20
    }
}
