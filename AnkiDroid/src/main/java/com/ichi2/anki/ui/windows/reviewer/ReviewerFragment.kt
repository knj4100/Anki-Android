// SPDX-License-Identifier: GPL-3.0-or-later

package com.ichi2.anki.ui.windows.reviewer

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.KeyEvent
import android.view.MenuItem
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.RadioGroup
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.VisibleForTesting
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.ActionMenuView
import androidx.appcompat.widget.SwitchCompat
import androidx.compose.runtime.getValue
import androidx.constraintlayout.widget.ConstraintLayout
import androidx.core.content.ContextCompat
import androidx.core.content.getSystemService
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.core.view.updatePadding
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentManager
import androidx.fragment.app.commit
import androidx.fragment.app.viewModels
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.ichi2.anki.CollectionManager
import com.ichi2.anki.CommonString
import com.ichi2.anki.DispatchKeyEventListener
import com.ichi2.anki.Flag
import com.ichi2.anki.R
import com.ichi2.anki.android.AnkiShakeDetector
import com.ichi2.anki.cardviewer.Gesture
import com.ichi2.anki.common.annotations.NeedsTest
import com.ichi2.anki.common.destinations.DeckOptionsDestination
import com.ichi2.anki.common.destinations.navigate
import com.ichi2.anki.common.utils.android.isRobolectric
import com.ichi2.anki.common.utils.dp
import com.ichi2.anki.databinding.FragmentReviewerBinding
import com.ichi2.anki.dialogs.showDeckOptionsSelectionDialog
import com.ichi2.anki.dialogs.tags.TagsDialogFactory
import com.ichi2.anki.dialogs.tags.TagsDialogListener
import com.ichi2.anki.model.CardStateFilter
import com.ichi2.anki.preferences.reviewer.ViewerAction
import com.ichi2.anki.preferences.reviewer.WhiteboardAction
import com.ichi2.anki.previewer.CardViewerActivity
import com.ichi2.anki.previewer.CardViewerFragment
import com.ichi2.anki.previewer.TypeAnswer
import com.ichi2.anki.previewer.setFrameStyle
import com.ichi2.anki.previewer.stdHtml
import com.ichi2.anki.reviewer.BindingMap
import com.ichi2.anki.reviewer.ReviewerBinding
import com.ichi2.anki.scheduling.ForgetCardsDialog
import com.ichi2.anki.scheduling.SetDueDateDialog
import com.ichi2.anki.scheduling.registerOnForgetHandler
import com.ichi2.anki.settings.Prefs
import com.ichi2.anki.settings.enums.FrameStyle
import com.ichi2.anki.settings.enums.HideSystemBars
import com.ichi2.anki.settings.enums.ToolbarPosition
import com.ichi2.anki.snackbar.BaseSnackbarBuilderProvider
import com.ichi2.anki.snackbar.SnackbarBuilder
import com.ichi2.anki.snackbar.showSnackbar
import com.ichi2.anki.ui.windows.reviewer.audiorecord.CheckPronunciationFragment
import com.ichi2.anki.ui.windows.reviewer.whiteboard.WhiteboardFragment
import com.ichi2.anki.utils.CollectionPreferences
import com.ichi2.anki.utils.ext.collectInViewLifecycle
import com.ichi2.anki.utils.ext.sharedPrefs
import com.ichi2.anki.utils.ext.showDialogFragment
import com.ichi2.anki.utils.ext.window
import com.ichi2.anki.verticalreader.EpubLibrary
import com.ichi2.anki.verticalreader.EpubReader
import com.ichi2.anki.verticalreader.VerticalTypeset
import com.ichi2.anki.workarounds.SafeWebViewLayout
import com.ichi2.compose.theme.AnkiDroidTheme
import com.ichi2.themes.Themes
import com.ichi2.ui.TypeAnswerEditText
import com.ichi2.utils.ViewGroupUtils.setRenderWorkaround
import com.ichi2.utils.show
import com.squareup.seismic.ShakeDetector
import dev.androidbroadcast.vbpd.viewBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import timber.log.Timber
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.reflect.jvm.jvmName
import kotlin.time.Duration.Companion.milliseconds

class ReviewerFragment :
    CardViewerFragment(R.layout.fragment_reviewer),
    BaseSnackbarBuilderProvider,
    ActionMenuView.OnMenuItemClickListener,
    DispatchKeyEventListener,
    TagsDialogListener,
    ShakeDetector.Listener {
    override val viewModel: ReviewerViewModel by viewModels()

    @VisibleForTesting
    internal val binding by viewBinding(FragmentReviewerBinding::bind)

    override val webViewLayout: SafeWebViewLayout get() = binding.webViewLayout
    private lateinit var bindingMap: BindingMap<ReviewerBinding, ViewerAction>
    private lateinit var reviewerWebViewClient: ReviewerWebViewClient

    // フォーク独自機能：EPUB 読書（この画面の中で開く。復習とは切り離す）
    private var epubBook: EpubReader.Book? = null

    /**
     * 表示中の EPUB がトップ画面（デッキリスト）から開かれたかどうか。
     * デッキリストから開いた場合、この画面の背後では「前回学習したデッキ」の
     * 学習セッションが始まっており、EPUB を閉じてカード表示へ戻すとその
     * デッキへ移動してしまう。デッキリスト由来のときは、閉じる操作で
     * この画面ごと終了してデッキリストへ戻る。
     */
    private var epubFromDeckList = false

    /** トップ画面（デッキリスト）から渡された、開くべきライブラリ本の ID。ページ読み込み完了後に消費する。 */
    private var pendingEpubBookId: String? = null

    /**
     * EPUB の読み込み中かどうか。読み込み中は不透明な覆いを出して
     * 背後のカードを見せず、入力も通さない（供給完了で外れる）。
     */
    private var epubLoading = false

    /** 読み込み中の EPUB がデッキリスト由来かどうか（戻る操作で画面ごと閉じる）。 */
    private var epubLoadingFromDeckList = false

    /** 読み込みの世代。キャンセルされた読み込みの結果を捨てるために使う。 */
    private var epubLoadGeneration = 0

    /** 目次画面を表示中かどうか（戻る操作の分岐に使う）。 */
    private var epubTocShown = false

    /** JS から通知される、今読んでいる段落に対応する目次項目の位置。-1 は「対応する項目なし」。 */
    private var epubCurrentTocIndex = -1

    /** 目次画面のアダプタ（開いている間だけ保持する）。 */
    private var epubTocAdapter: EpubTocAdapter? = null

    private val epubPicker =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            if (uri != null) loadEpub(uri)
        }
    private var shakeDetector: AnkiShakeDetector? = null
    private val whiteboardFragment get() = childFragmentManager.findFragmentByTag(WhiteboardFragment::class.jvmName) as? WhiteboardFragment
    private val isBigScreen: Boolean get() = resources.configuration.smallestScreenWidthDp >= 720

    override val baseSnackbarBuilder: SnackbarBuilder = {
        anchorView =
            when {
                binding.typeAnswerContainer.isVisible -> binding.typeAnswerContainer
                binding.answerArea.isVisible -> binding.answerArea
                Prefs.toolbarPosition == ToolbarPosition.BOTTOM -> binding.toolsLayout
                else -> null
            }
    }

    private lateinit var tagsDialogFactory: TagsDialogFactory

    override fun onLoadInitialHtml(): String {
        val html =
            stdHtml(
                context = requireContext(),
                extraJsAssets = listOf("scripts/ankidroid-reviewer.js", "scripts/type-answer.js"),
                nightMode = Themes.isNightTheme,
            )
        // 組版表示（フォーク独自機能）：シェルHTMLに組版用スクリプトを差し込む。
        // スクリプト側が #qa の内容差し替えを監視して組み直す。
        // 対象外のカード（画像・音声等）はスクリプト側で通常表示のままにされる。
        // モードが OFF のときも差し込んでおく：学習中のメニューから ON へ
        // 切り替える際に、スクリプト側の再適用フックが必要になるため。
        return VerticalTypeset.injectHtml(requireContext(), html, includeWhenOff = true)
    }

    override fun onStart() {
        super.onStart()
        shakeDetector?.start()
    }

    override fun onStop() {
        super.onStop()
        if (!requireActivity().isChangingConfigurations) {
            viewModel.stopAutoAdvance()
        }
        shakeDetector?.stop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        tagsDialogFactory = TagsDialogFactory(this).attachToActivity<TagsDialogFactory>(requireActivity())
    }

    override fun onViewCreated(
        view: View,
        savedInstanceState: Bundle?,
    ) {
        super.onViewCreated(view, savedInstanceState)

        // フォーク独自機能：トップ画面から本を開く指定があれば控えておき、
        // ページ読み込み完了後（onPageFinished）に開く。extra は消費したら消し、
        // 画面再生成で同じ本が開き直さないようにする（v6 の「EPUB セッションは
        // メモリ上のみ」という扱いに合わせる。再開は保存済みの読書位置から行える）。
        pendingEpubBookId = requireActivity().intent.getStringExtra(EXTRA_EPUB_BOOK_ID)
        if (pendingEpubBookId != null) {
            requireActivity().intent.removeExtra(EXTRA_EPUB_BOOK_ID)
            // 本の供給が終わるまで、背後で始まる学習セッションのカードを
            // 見せないよう、最初から読み込み中表示で覆う
            epubLoadingFromDeckList = true
            showEpubLoading(EpubLibrary.titleFor(requireContext(), pendingEpubBookId!!))
        }

        binding.backButton.setOnClickListener {
            // 目次画面を開いている間は、戻る操作は目次画面を閉じるだけ
            // （読書位置は変えない）
            if (epubTocShown) {
                hideEpubTocScreen()
            } else if (epubBook != null) {
                // EPUB 表示中は EPUB を閉じる（デッキリストから開いた場合は
                // closeEpub が画面ごと閉じて一覧へ戻す）
                closeEpub()
            } else if (epubLoading) {
                cancelEpubLoading()
            } else {
                requireActivity().finish()
            }
        }

        // 端末の戻る操作も、EPUB 表示中は EPUB を閉じる操作にする
        requireActivity().onBackPressedDispatcher.addCallback(
            viewLifecycleOwner,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (epubTocShown) {
                        hideEpubTocScreen()
                    } else if (epubBook != null) {
                        closeEpub()
                    } else if (epubLoading) {
                        cancelEpubLoading()
                    } else {
                        isEnabled = false
                        requireActivity().onBackPressedDispatcher.onBackPressed()
                    }
                }
            },
        )

        // 目次画面（フォーク独自機能）：一覧のレイアウトと閉じるボタン
        binding.epubTocList.layoutManager = LinearLayoutManager(requireContext())
        binding.epubTocClose.setOnClickListener { hideEpubTocScreen() }

        setupBindings()
        setupImmersiveMode()
        setupTypeAnswer()
        setupAnswerButtons()
        setupCounts()
        setupMenu()
        setupToolbarPosition()
        setupAnswerTimer()
        setupMargins()
        setupResetProgress()
        setupCheckPronunciation()
        setupActions()
        setupWhiteboard()
        setupTimebox()

        val viewScope = viewLifecycleOwner.lifecycleScope

        viewModel.finishResultFlow
            .onEach { result ->
                requireActivity().run {
                    setResult(result)
                    finish()
                }
            }.launchIn(viewScope)

        viewModel.gestureFlow.collectInViewLifecycle { rawGesture ->
            // EPUB 表示中・読み込み中は復習ジェスチャーを通さない（読書に専念させる）
            if (epubBook == null && !epubLoading) {
                reviewerWebViewClient.onGesture(rawGesture)
            }
        }

        viewModel.statesMutationEvalFlow
            .onEach { eval ->
                // Completion is signaled by `statesMutated`
                webViewLayout.evaluateJavascript(eval) { result ->
                    // eval failed, usually a syntax error
                    // Note: this is `"null"`, not null
                    if ("null" == result) {
                        viewModel.onStateMutationCallback()
                    }
                }
            }.launchIn(viewScope)

        viewModel.showingAnswer
            .onEach { showingAnswer ->
                // reset zoom if flipped
                if (showingAnswer) reviewerWebViewClient.resetZoom()
                // focus on the whole layout so motion controllers can be captured
                // without navigating the other View elements
                binding.rootLayout.requestFocus()
            }.launchIn(viewScope)

        viewModel.onCardUpdatedFlow
            .onEach {
                // reset zoom if the card changes (incl. bury/suspend)
                reviewerWebViewClient.resetZoom()
                binding.typeAnswerEditText.text = null
                whiteboardFragment?.resetCanvas()
            }.launchIn(viewScope)

        viewModel.navigateFlow.collectInViewLifecycle { destination ->
            if (destination is DeckOptionsDestination && destination.options.size > 1) {
                requireContext().showDeckOptionsSelectionDialog(destination.options) { selectedOption ->
                    Timber.i("Deck options target selected: ${selectedOption.deckId}")
                    navigate(
                        destination.copy(
                            deckId = selectedOption.deckId,
                            isFiltered = selectedOption.isFiltered,
                        ),
                    )
                }
                return@collectInViewLifecycle
            }
            navigate(destination)
        }

        binding.webViewContainer.setFrameStyle()

        if (Prefs.showAnswerFeedback) {
            viewModel.answerFeedbackFlow.collectInViewLifecycle { rating ->
                binding.answerFeedback.show(rating)
            }
        }

        if (Prefs.keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        setRenderWorkaround(requireActivity())
    }

    override fun onWebViewRecreated() {
        super.onWebViewRecreated()
        setRenderWorkaround(requireActivity())
    }

    private fun setupTypeAnswer() {
        binding.typeAnswerEditText.apply {
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_DONE) {
                    viewModel.onShowAnswer()
                    return@setOnEditorActionListener true
                }
                false
            }
            setOnFocusChangeListener { editTextView, hasFocus ->
                val insetsController = WindowInsetsControllerCompat(window, editTextView)
                if (hasFocus) {
                    insetsController.show(WindowInsetsCompat.Type.ime())
                } else {
                    insetsController.hide(WindowInsetsCompat.Type.ime())
                }
            }
        }

        val isHtmlTypeAnswerEnabled = Prefs.isHtmlTypeAnswerEnabled
        val autoFocusTypeAnswer = Prefs.autoFocusTypeAnswer

        /**
         * Sync keyboard suggestions and `imeHintLocales` on the answer field to match
         * [typeInAnswer]. Returns `true` if anything changed (caller should `restartInput()`).
         *
         * @see TypeAnswerEditText.noSuggest
         */
        fun TypeAnswerEditText.syncTypeAnswerProperties(typeInAnswer: TypeAnswer): Boolean {
            var changed = false
            if (noSuggest != typeInAnswer.noSuggest) {
                noSuggest = typeInAnswer.noSuggest
                changed = true
            }
            if (imeHintLocales != typeInAnswer.imeHintLocales) {
                imeHintLocales = typeInAnswer.imeHintLocales
                changed = true
            }
            return changed
        }

        viewModel.typeAnswerFlow.collectInViewLifecycle { typeInAnswer ->
            if (typeInAnswer == null) {
                binding.typeAnswerContainer.isVisible = false
                return@collectInViewLifecycle
            }

            if (isHtmlTypeAnswerEnabled) {
                if (!autoFocusTypeAnswer) return@collectInViewLifecycle
                webViewLayout.focusOnWebView()
                // `evaluateJavascript()` doesn't trigger the IME unless the WebView
                // has been touched before, so ´loadUrl()` is used instead.
                webViewLayout.loadUrl("javascript:document.getElementById('typeans')?.focus();")
                return@collectInViewLifecycle
            }

            binding.typeAnswerContainer.isVisible = true
            binding.typeAnswerEditText.apply {
                if (syncTypeAnswerProperties(typeInAnswer)) {
                    context?.getSystemService<InputMethodManager>()?.restartInput(this)
                }
                if (autoFocusTypeAnswer) {
                    requestFocus()
                }
            }
        }

        viewModel.onTypedAnswerResultFlow.collectInViewLifecycle { request ->
            if (isHtmlTypeAnswerEnabled) {
                val script = """document.getElementById("typeans").value;"""
                webViewLayout.evaluateJavascript(script) { callback ->
                    // the retuned string comes with surrounding `"`, so remove it once
                    val typedAnswer = callback.removeSurrounding("\"")
                    request.complete(typedAnswer)
                }
            } else {
                val typedAnswer = binding.typeAnswerEditText.text.toString()
                request.complete(typedAnswer)
            }
        }
    }

    @NeedsTest("Whiteboard takes priority on key events")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // EPUB 表示中・読み込み中はレビュアーのキー割当を通さない
        if (epubBook != null || epubLoading) return false
        if (
            event.action != KeyEvent.ACTION_DOWN ||
            view?.let { binding.typeAnswerEditText }?.isFocused == true
        ) {
            return false
        }
        return whiteboardFragment?.dispatchKeyEvent(event) == true || bindingMap.onKeyDown(event)
    }

    override fun onMenuItemClick(item: MenuItem): Boolean {
        Timber.v("ReviewerFragment::onMenuItemClick %s", item)
        // EPUB（フォーク独自機能）はファイル選択を開くため、ここで横取りする
        if (item.itemId == R.id.action_epub_open) {
            epubPicker.launch(arrayOf("application/epub+zip", "application/octet-stream"))
            return true
        }
        // 組版設定（フォーク独自機能）はダイアログを開くため、ここで横取りする
        if (item.itemId == R.id.action_typeset_settings) {
            showTypesetSettingsDialog()
            return true
        }
        // EPUB の目次（フォーク独自機能）もここで横取りする
        if (item.itemId == R.id.action_epub_toc) {
            showEpubTocScreen()
            return true
        }
        // EPUB 表示中・読み込み中は、カードに対する操作（編集・保留など）を通さない
        if (epubBook != null || epubLoading) {
            showSnackbar(getString(R.string.vertical_typeset_epub_mode_notice))
            return true
        }
        if (item.hasSubMenu()) return false
        val action = ViewerAction.fromId(item.itemId)
        viewModel.executeAction(action)
        return true
    }

    /**
     * 組版設定ダイアログ（フォーク独自機能）。
     * 変更はその場で SharedPreferences（設定画面と同一キー）へ保存され、
     * スクリプト側の再適用フック経由で表示中のカードへ即時反映される。
     */
    private fun showTypesetSettingsDialog() {
        val context = requireContext()
        val view = layoutInflater.inflate(R.layout.dialog_typeset_settings, null)
        val modeGroup = view.findViewById<RadioGroup>(R.id.typeset_mode_group)
        val fontGroup = view.findViewById<RadioGroup>(R.id.typeset_font_group)
        val fontSizeSeek = view.findViewById<SeekBar>(R.id.typeset_font_size_seek)
        val fontSizeValue = view.findViewById<TextView>(R.id.typeset_font_size_value)
        val letterSpacingSeek = view.findViewById<SeekBar>(R.id.typeset_letter_spacing_seek)
        val letterSpacingValue = view.findViewById<TextView>(R.id.typeset_letter_spacing_value)
        val lineHeightSeek = view.findViewById<SeekBar>(R.id.typeset_line_height_seek)
        val lineHeightValue = view.findViewById<TextView>(R.id.typeset_line_height_value)
        val paddingYSeek = view.findViewById<SeekBar>(R.id.typeset_padding_y_seek)
        val paddingYValue = view.findViewById<TextView>(R.id.typeset_padding_y_value)
        val paddingXSeek = view.findViewById<SeekBar>(R.id.typeset_padding_x_seek)
        val paddingXValue = view.findViewById<TextView>(R.id.typeset_padding_x_value)
        val latinScaleSeek = view.findViewById<SeekBar>(R.id.typeset_latin_scale_seek)
        val latinScaleValue = view.findViewById<TextView>(R.id.typeset_latin_scale_value)
        val dividesSwitch = view.findViewById<SwitchCompat>(R.id.typeset_divides_switch)

        val current = VerticalTypeset.settings(context)
        // EPUB 読書中は、向きの初期表示を「その本で有効な向き」にする
        // （ユーザー選択 ＞ 本の指定 ＞ 全体設定。OFF は選ばない）
        val dialogEpubBook = epubBook
        val initialMode =
            if (dialogEpubBook != null) {
                when (
                    EpubReader.savedDirection(context, dialogEpubBook.bookId)
                        ?: dialogEpubBook.direction
                ) {
                    "vertical" -> VerticalTypeset.Mode.VERTICAL
                    "horizontal" -> VerticalTypeset.Mode.HORIZONTAL
                    else ->
                        current.mode.takeIf { it != VerticalTypeset.Mode.OFF }
                            ?: VerticalTypeset.Mode.VERTICAL
                }
            } else {
                current.mode
            }
        modeGroup.check(
            when (initialMode) {
                VerticalTypeset.Mode.VERTICAL -> R.id.typeset_mode_vertical
                VerticalTypeset.Mode.HORIZONTAL -> R.id.typeset_mode_horizontal
                VerticalTypeset.Mode.OFF -> R.id.typeset_mode_off
            },
        )
        fontGroup.check(
            when (current.font) {
                VerticalTypeset.Font.ZENKAKU -> R.id.typeset_font_zenkaku
                VerticalTypeset.Font.NOTO -> R.id.typeset_font_noto
                VerticalTypeset.Font.SHIPPORI -> R.id.typeset_font_shippori
            },
        )
        fontSizeSeek.progress = current.fontSize - 12
        letterSpacingSeek.progress = (current.letterSpacing * 10).roundToInt()
        lineHeightSeek.progress = (current.lineHeightScale * 10).roundToInt() - 12
        paddingYSeek.progress = current.paddingY
        paddingXSeek.progress = current.paddingX
        latinScaleSeek.progress = current.latinScalePercent - 50
        dividesSwitch.isChecked = current.dividesByWords

        fun readSettings(): VerticalTypeset.Settings =
            VerticalTypeset.Settings(
                mode =
                    when (modeGroup.checkedRadioButtonId) {
                        R.id.typeset_mode_horizontal -> VerticalTypeset.Mode.HORIZONTAL
                        R.id.typeset_mode_off -> VerticalTypeset.Mode.OFF
                        else -> VerticalTypeset.Mode.VERTICAL
                    },
                font =
                    when (fontGroup.checkedRadioButtonId) {
                        R.id.typeset_font_noto -> VerticalTypeset.Font.NOTO
                        R.id.typeset_font_shippori -> VerticalTypeset.Font.SHIPPORI
                        else -> VerticalTypeset.Font.ZENKAKU
                    },
                fontSize = fontSizeSeek.progress + 12,
                letterSpacing = letterSpacingSeek.progress / 10f,
                lineHeightScale = (lineHeightSeek.progress + 12) / 10f,
                paddingY = paddingYSeek.progress,
                paddingX = paddingXSeek.progress,
                dividesByWords = dividesSwitch.isChecked,
                latinScalePercent = latinScaleSeek.progress + 50,
            )

        fun refreshValues() {
            val s = readSettings()
            fontSizeValue.text = s.fontSize.toString()
            letterSpacingValue.text = String.format(Locale.ROOT, "%.1f", s.letterSpacing)
            lineHeightValue.text = String.format(Locale.ROOT, "%.1f", s.lineHeightScale)
            paddingYValue.text = s.paddingY.toString()
            paddingXValue.text = s.paddingX.toString()
            latinScaleValue.text = "${s.latinScalePercent}%"
        }

        fun apply() {
            val newSettings = readSettings()
            val book = epubBook
            if (book != null && newSettings.mode != VerticalTypeset.Mode.OFF) {
                // EPUB 読書中：向きは「その本の設定」として保存し、全体
                // 設定の向きは変えない（本の指定とユーザーの選択は別の
                // 設定）。向き以外の項目は従来どおり全体設定として保存
                // する。EPUB を閉じるときは finishEpubMode が全体設定の
                // 内容で再適用する。
                if (newSettings.mode != initialMode) {
                    val dir = newSettings.mode.prefValue
                    EpubReader.saveDirection(context, book.bookId, dir)
                    val quotedDir = JSONObject.quote(dir)
                    webViewLayout.evaluateJavascript(
                        "window.__vrEpubSetDirection && window.__vrEpubSetDirection($quotedDir)",
                    )
                }
                val globalSettings =
                    newSettings.copy(mode = VerticalTypeset.settings(context).mode)
                VerticalTypeset.saveSettings(context, globalSettings)
                val json = VerticalTypeset.configJson(newSettings)
                webViewLayout.evaluateJavascript("window.__vrApplyConfig && window.__vrApplyConfig($json)")
            } else {
                VerticalTypeset.saveSettings(context, newSettings)
                val json = VerticalTypeset.configJson(newSettings)
                webViewLayout.evaluateJavascript("window.__vrApplyConfig && window.__vrApplyConfig($json)")
            }
            refreshValues()
        }

        val seekListener =
            object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(
                    seekBar: SeekBar?,
                    progress: Int,
                    fromUser: Boolean,
                ) {
                    if (fromUser) apply()
                }

                override fun onStartTrackingTouch(seekBar: SeekBar?) {}

                override fun onStopTrackingTouch(seekBar: SeekBar?) {}
            }
        listOf(fontSizeSeek, letterSpacingSeek, lineHeightSeek, paddingYSeek, paddingXSeek, latinScaleSeek)
            .forEach { it.setOnSeekBarChangeListener(seekListener) }
        modeGroup.setOnCheckedChangeListener { _, _ -> apply() }
        fontGroup.setOnCheckedChangeListener { _, _ -> apply() }
        dividesSwitch.setOnCheckedChangeListener { _, _ -> apply() }
        refreshValues()

        AlertDialog.Builder(context)
            .setTitle(R.string.vertical_typeset_dialog_title)
            .setView(view)
            .setPositiveButton(CommonString.dialog_ok) { _, _ -> }
            .show()
    }

    /**
     * EPUB 読書（フォーク独自機能）。
     *
     * 専用画面は作らず、この学習画面のカード表示領域（WebView）の中で
     * 段落を表示する。組版・組版設定・ジェスチャーの基盤はカード表示と
     * 同じものを使い、段落の供給と前後移動はスクリプト側
     * （vertical_typeset.js の __vrEpub*）が担う。
     *
     * 復習との切り離し：表示中は回答ボタン領域を隠し、ジェスチャー・
     * キー割当・カード操作メニューを通さない。読書位置は
     * SharedPreferences にのみ保存し、コレクションやスケジューラには
     * 一切触れない。裏面は存在しない（段落は単面表示）。
     */
    private fun loadEpub(
        uri: Uri,
        fromLibrary: Boolean = false,
        fromDeckList: Boolean = false,
        loadingTitle: String? = null,
    ) {
        val context = requireContext()
        if (fromDeckList) epubLoadingFromDeckList = true
        // 供給が終わるまで背後のカードを見せない（読み込み中表示で覆う。
        // 外れるのはスクリプト側から最初の画面が出たとき）
        showEpubLoading(loadingTitle)
        val generation = ++epubLoadGeneration
        viewLifecycleOwner.lifecycleScope.launch {
            val result =
                runCatching {
                    withContext(Dispatchers.IO) { EpubReader.load(context, uri) }
                }
            // 読み込みがキャンセルされていたら結果は捨てる
            if (generation != epubLoadGeneration) return@launch
            result.fold(
                onSuccess = { book ->
                    startEpub(book, fromDeckList = fromDeckList)
                    if (!fromLibrary) {
                        // この画面から直接開いた本もライブラリへ登録し、
                        // トップ画面の一覧に並ぶようにする（登録に失敗しても
                        // 読書はそのまま続けられる）。
                        viewLifecycleOwner.lifecycleScope.launch {
                            runCatching {
                                withContext(Dispatchers.IO) { EpubLibrary.importBook(context, uri) }
                            }.onFailure { error ->
                                Timber.w(error, "EPUB: failed to register book in library")
                            }
                        }
                    }
                },
                onFailure = { error ->
                    hideEpubLoading()
                    Timber.w(error, "EPUB: failed to load %s", uri)
                    showSnackbar(
                        getString(
                            if (error is EpubReader.DrmException) {
                                R.string.vertical_typeset_epub_error_drm
                            } else {
                                R.string.vertical_typeset_epub_error_parse
                            },
                        ),
                    )
                },
            )
        }
    }

    /** トップ画面（デッキリスト）で選ばれたライブラリ本を開く。 */
    private fun openLibraryBook(bookId: String) {
        val file = EpubLibrary.fileFor(requireContext(), bookId)
        if (!file.exists()) {
            hideEpubLoading()
            Timber.w("EPUB: library file missing for book %s", bookId)
            showSnackbar(getString(R.string.vertical_typeset_epub_error_parse))
            return
        }
        loadEpub(
            Uri.fromFile(file),
            fromLibrary = true,
            fromDeckList = true,
            loadingTitle = EpubLibrary.titleFor(requireContext(), bookId),
        )
    }

    /** EPUB の読み込み中表示を出す（背後のカードを見せない）。 */
    private fun showEpubLoading(title: String?) {
        epubLoading = true
        binding.epubLoadingTitle.text =
            title?.takeIf { it.isNotBlank() }
                ?: getString(R.string.vertical_typeset_epub_kind)
        binding.epubLoadingOverlay.isVisible = true
        binding.answerArea.isVisible = false
        binding.typeAnswerContainer.isVisible = false
    }

    /** EPUB の読み込み中表示を消す（本が開いた・失敗した・閉じたとき）。 */
    private fun hideEpubLoading() {
        if (!epubLoading) return
        epubLoading = false
        epubLoadingFromDeckList = false
        binding.epubLoadingOverlay.isVisible = false
        if (epubBook == null) {
            binding.answerArea.isVisible = Prefs.showAnswerButtons
        }
    }

    /** 読み込み中の EPUB を取りやめる（戻る操作）。 */
    private fun cancelEpubLoading() {
        // 世代を進めて、進行中の読み込み結果を捨てさせる
        epubLoadGeneration++
        val fromDeckList = epubLoadingFromDeckList
        hideEpubLoading()
        if (fromDeckList) requireActivity().finish()
    }

    private fun startEpub(
        book: EpubReader.Book,
        fromDeckList: Boolean = false,
    ) {
        // 前の本のファイル-backed 画像ソースがあれば解放する
        if (epubBook != null && epubBook !== book) {
            (epubBook?.imageSource as? java.io.Closeable)?.let { source ->
                runCatching { source.close() }
            }
        }
        epubBook = book
        epubFromDeckList = fromDeckList
        // 新しい本では現在位置の目次項目は未確定（JS の開始通知で入る）
        epubCurrentTocIndex = -1
        // 読み込み中表示には実際の書名を出す（解析が済んだ時点で分かる）
        if (epubLoading && book.title.isNotBlank()) {
            binding.epubLoadingTitle.text = book.title
        }
        // 復習UI（回答ボタン）を隠して読書モードにする
        binding.answerArea.isVisible = false
        val startIndex = EpubReader.savedPosition(requireContext(), book.bookId)
        // スクリプト側へは「CSS → 目次 → 画像パス一覧 → 章（まとめて）
        // → 開始」の順に渡す（v13：画像バイト列は送らず、表示時に
        // epubimg: スキームで引く。章はバッチ化して往復を減らす）
        // 書籍 CSS は本ごとに最低1回送る（無ければ空文字。スクリプト側は
        // 最初の呼び出しで前書籍のルールを破棄する）
        if (book.stylesheets.isEmpty()) {
            webViewLayout.evaluateJavascript("window.__vrEpubAddCss && window.__vrEpubAddCss('')")
        } else {
            book.stylesheets.forEach { css ->
                val quoted = JSONObject.quote(css)
                webViewLayout.evaluateJavascript(
                    "window.__vrEpubAddCss && window.__vrEpubAddCss($quoted)",
                )
            }
        }
        val tocJson = JSONArray()
        book.toc.forEach { entry ->
            tocJson.put(
                JSONObject()
                    .put("title", entry.label)
                    .put("chapter", entry.chapterIndex)
                    .put("fragment", entry.fragment),
            )
        }
        val quotedToc = JSONObject.quote(tocJson.toString())
        webViewLayout.evaluateJavascript("window.__vrEpubAddToc && window.__vrEpubAddToc($quotedToc)")
        // 画像はパス一覧だけを渡す
        val imagesJson = JSONArray()
        book.imageMediaTypes.keys.forEach { path -> imagesJson.put(path) }
        val quotedImages = JSONObject.quote(imagesJson.toString())
        webViewLayout.evaluateJavascript(
            "window.__vrEpubSetImages && window.__vrEpubSetImages($quotedImages)",
        )
        // 章はバッチで渡す（1回の受け渡しが大きくなりすぎないよう分割）
        var batch = JSONArray()
        var batchChars = 0
        fun flushChapters() {
            if (batch.length() == 0) return
            val quoted = JSONObject.quote(batch.toString())
            webViewLayout.evaluateJavascript(
                "window.__vrEpubAddChapters && window.__vrEpubAddChapters($quoted)",
            )
            batch = JSONArray()
            batchChars = 0
        }
        book.chapters.forEachIndexed { index, chapter ->
            batch.put(
                JSONObject()
                    .put("html", chapter)
                    .put("base", book.chapterPaths.getOrElse(index) { "" }),
            )
            batchChars += chapter.length
            if (batchChars >= EPUB_CHAPTER_BATCH_CHARS) flushChapters()
        }
        flushChapters()
        val payload =
            JSONObject()
                .put("title", book.title)
                .put("startIndex", startIndex)
        // 表紙と本ごとの向き指定があれば一緒に渡す。ユーザーがその本に
        // ついて選んだ向き（本ごとの設定）があれば、それも渡す
        // （優先順位はスクリプト側：ユーザー選択 ＞ 本の指定 ＞ 全体設定）。
        // 章ごとの段落数キャッシュがあれば渡し、開始位置の章だけを
        // 先に抽出できるようにする（残りは裏で順次抽出される）。
        book.coverPath?.let { payload.put("coverPath", it) }
        book.direction?.let { payload.put("direction", it) }
        EpubReader.savedDirection(requireContext(), book.bookId)
            ?.let { payload.put("userDirection", it) }
        EpubReader.chapterCounts(requireContext(), book.bookId)?.let { counts ->
            if (counts.size == book.chapters.size) {
                val countsJson = JSONArray()
                counts.forEach { countsJson.put(it) }
                payload.put("chapterCounts", countsJson)
            }
        }
        webViewLayout.evaluateJavascript("window.__vrEpubStart && window.__vrEpubStart(${payload.toString()})")
    }

    /**
     * epubimg: スキームの画像リクエストへ、開いている本から取り出した
     * バイト列を返す（WebView のワーカースレッドから呼ばれる）。
     */
    private fun epubImageResponse(url: Uri): WebResourceResponse {
        val path = url.path?.removePrefix("/").orEmpty()
        val book = epubBook
        val bytes =
            if (book != null && path.isNotEmpty()) {
                runCatching { book.imageSource.bytes(path) }.getOrNull()
            } else {
                null
            }
        if (bytes == null) {
            return WebResourceResponse("text/plain", "utf-8", null).apply {
                setStatusCodeAndReasonPhrase(404, "Not Found")
            }
        }
        val mime =
            book?.imageMediaTypes?.get(path)?.takeIf { it.startsWith("image/") }
                ?: "image/jpeg"
        return WebResourceResponse(mime, null, java.io.ByteArrayInputStream(bytes))
    }

    /**
     * EPUB の目次画面（フォーク独自機能）。旧・目次ダイアログの置き換えで、
     * レビュアー画面いっぱいの専用画面として開く。
     * 章の行をタップすると、その章へ移動して目次画面が閉じる。戻る操作
     * （端末バック／画面内の戻るボタン）では、読書位置を変えずに閉じる。
     * 今読んでいる段落に対応する項目はアダプタ側でハイライトする。
     * 目次データが無い本では、一覧の代わりに「目次はありません」と出す。
     */
    private fun showEpubTocScreen() {
        val book = epubBook
        if (book == null) {
            showSnackbar(getString(R.string.vertical_typeset_epub_toc_empty))
            return
        }
        val adapter =
            EpubTocAdapter(book.toc) { entry ->
                hideEpubTocScreen()
                val fragment = JSONObject.quote(entry.fragment)
                webViewLayout.evaluateJavascript(
                    "window.__vrEpubGoToChapter && " +
                        "window.__vrEpubGoToChapter(${entry.chapterIndex}, $fragment)",
                )
            }
        adapter.currentIndex = epubCurrentTocIndex
        epubTocAdapter = adapter
        binding.epubTocList.adapter = adapter
        val hasToc = book.toc.isNotEmpty()
        binding.epubTocEmpty.isVisible = !hasToc
        binding.epubTocList.isVisible = hasToc
        binding.epubTocOverlay.isVisible = true
        epubTocShown = true
        // 今読んでいる項目が見える位置まで一覧をスクロールしておく
        if (hasToc && epubCurrentTocIndex > 0) {
            binding.epubTocList.scrollToPosition(epubCurrentTocIndex)
        }
    }

    /** 目次画面を閉じる（読書位置は変えない）。 */
    private fun hideEpubTocScreen() {
        if (!epubTocShown) return
        epubTocShown = false
        binding.epubTocOverlay.isVisible = false
        epubTocAdapter = null
    }

    /** スクリプト側（段落ナビ・自己回復）からの vrepub: 通知を受ける。 */
    private fun handleEpubCommand(command: String) {
        when {
            command.startsWith("tocactive/") -> {
                // 今読んでいる段落に対応する目次項目（目次画面のハイライト用）
                epubCurrentTocIndex =
                    command.removePrefix("tocactive/").toIntOrNull() ?: -1
                epubTocAdapter?.currentIndex = epubCurrentTocIndex
            }
            command.startsWith("save/") -> {
                val index = command.removePrefix("save/").toIntOrNull() ?: return
                epubBook?.let { book ->
                    EpubReader.savePosition(requireContext(), book.bookId, index)
                }
            }
            command == "ready" -> {
                // 最初の画面が出た（読み込み中表示を外す合図。v13 からは
                // 段落総数の確定を待たずに最初の画面で外れる）
                hideEpubLoading()
            }
            command.startsWith("counts/") -> {
                // 章ごとの段落数（次回開くときの開始章の特定に使う
                // キャッシュ。-1 は未判明の章）
                val counts =
                    runCatching {
                        val array = JSONArray(command.removePrefix("counts/"))
                        List(array.length()) { array.optInt(it, -1) }
                    }.getOrNull() ?: return
                epubBook?.let { book ->
                    EpubReader.saveChapterCounts(requireContext(), book.bookId, counts)
                }
            }
            command.startsWith("total/") -> {
                // 段落総数を控える（トップ画面の一覧で「段落 n / 総数」と出すため）
                val count = command.removePrefix("total/").toIntOrNull() ?: return
                // 安全弁として、読み込み中表示が残っていたらここでも外す
                hideEpubLoading()
                epubBook?.let { book ->
                    EpubReader.saveParagraphCount(requireContext(), book.bookId, count)
                }
            }
            command == "close" -> {
                // __vrEpubStop 経由の通知（DOM はスクリプト側で復元済み）。
                // デッキリスト由来なら、この画面ごと閉じて一覧へ戻る。
                val fromDeckList = epubFromDeckList
                finishEpubMode()
                if (fromDeckList) requireActivity().finish()
            }
            command == "error/empty" -> {
                val fromDeckList = epubFromDeckList
                finishEpubMode()
                if (fromDeckList) {
                    // 画面ごと閉じるため、理由は Toast で見えるようにする
                    val appContext = requireContext().applicationContext
                    Toast.makeText(appContext, R.string.vertical_typeset_epub_error_empty, Toast.LENGTH_LONG).show()
                    requireActivity().finish()
                } else {
                    showSnackbar(getString(R.string.vertical_typeset_epub_error_empty))
                }
            }
            command == "error/unsupported" -> {
                val fromDeckList = epubFromDeckList
                finishEpubMode()
                if (fromDeckList) {
                    val appContext = requireContext().applicationContext
                    Toast.makeText(appContext, R.string.vertical_typeset_epub_error_parse, Toast.LENGTH_LONG).show()
                    requireActivity().finish()
                } else {
                    showSnackbar(getString(R.string.vertical_typeset_epub_error_parse))
                }
            }
        }
    }

    /** EPUB を閉じる（DOM の復元はスクリプト側の __vrEpubStop が行う）。 */
    private fun exitEpub() {
        webViewLayout.evaluateJavascript("window.__vrEpubStop && window.__vrEpubStop()")
        finishEpubMode()
    }

    /**
     * 戻る操作で EPUB を閉じる。入口によって戻り先を変える：
     * - デッキリストから開いた場合：背後で始まっている学習セッション
     *   （前回学習したデッキ）には戻らず、この画面ごと終了して
     *   デッキリストへ戻る。DOM の復元は不要（画面が破棄される）で、
     *   読書位置は移動のたびに保存済み。
     * - 学習中のレビュアーから開いた場合：従来どおり背後のカード表示へ戻る。
     */
    private fun closeEpub() {
        if (epubFromDeckList) {
            finishEpubMode()
            requireActivity().finish()
        } else {
            exitEpub()
        }
    }

    /** EPUB モードの後片付け（複数経路から呼ばれても安全な冪等処理）。 */
    private fun finishEpubMode() {
        hideEpubLoading()
        hideEpubTocScreen()
        epubCurrentTocIndex = -1
        if (epubBook == null) return
        // ファイル-backed の画像ソース（ZipFile）を解放する
        (epubBook?.imageSource as? java.io.Closeable)?.let { source ->
            runCatching { source.close() }
        }
        epubBook = null
        epubFromDeckList = false
        binding.answerArea.isVisible = Prefs.showAnswerButtons
        // EPUB 中に組版設定（向き等）を変えた場合に備え、カード表示は
        // 全体設定の内容で再適用しておく
        val json =
            VerticalTypeset.configJson(VerticalTypeset.settings(requireContext()))
        webViewLayout.evaluateJavascript("window.__vrApplyConfig && window.__vrApplyConfig($json)")
    }

    @NeedsTest("Whiteboard takes priority on shake events")
    override fun hearShake() {
        // Sensor events still arrive while a dialog or another window covers the reviewer.
        if (view?.hasWindowFocus() != true) {
            Timber.d("Ignoring shake: reviewer window does not have focus")
            return
        }

        if (whiteboardFragment?.onScreenShake() != true) {
            bindingMap.onGesture(Gesture.SHAKE)
        }
    }

    private fun setupBindings() {
        bindingMap = BindingMap(sharedPrefs(), ViewerAction.entries, viewModel)
        binding.root.setOnGenericMotionListener { _, event ->
            bindingMap.onGenericMotionEvent(event)
        }
        if (isBound(Gesture.SHAKE)) {
            shakeDetector = AnkiShakeDetector.createInstance(requireContext(), this)
        }
    }

    private fun isBound(gesture: Gesture): Boolean =
        bindingMap.isBound(gesture) || BindingMap(sharedPrefs(), WhiteboardAction.entries).isBound(gesture)

    private fun setupAnswerButtons() {
        if (!Prefs.showAnswerButtons) {
            binding.answerArea.isVisible = false
            return
        }

        val insetsController = WindowInsetsControllerCompat(window, binding.rootLayout)
        viewModel.showingAnswer
            .onEach { isAnswerShown ->
                if (isAnswerShown) {
                    insetsController.hide(WindowInsetsCompat.Type.ime())
                }
            }.launchIn(viewLifecycleOwner.lifecycleScope)

        val showHardAndEasyButtons = !Prefs.hideHardAndEasyButtons
        val buttonsHeightPercentage = Prefs.newStudyScreenAnswerButtonSize
        val useThemeColors = Prefs.answerButtonsUseThemeColors
        binding.answerArea.setContent {
            AnkiDroidTheme {
                val isAnswerShown by viewModel.showingAnswer.collectAsStateWithLifecycle()
                val nextTimes by viewModel.answerButtonsNextTimeFlow.collectAsStateWithLifecycle()
                AnswerArea(
                    isAnswerShown = isAnswerShown,
                    nextTimes = nextTimes,
                    onRatingClicked = { viewModel.answerCard(it) },
                    onShowAnswerClicked = { viewModel.onShowAnswer() },
                    showHardAndEasyButtons = showHardAndEasyButtons,
                    buttonsHeightPercentage = buttonsHeightPercentage,
                    useThemeColors = useThemeColors,
                )
            }
        }
    }

    private fun setupCounts() {
        viewModel.countsFlow.collectInViewLifecycle { counts ->
            binding.studyCounts.updateCounts(counts)
        }

        lifecycleScope.launch {
            if (!CollectionPreferences.getShowRemainingDueCounts()) {
                binding.studyCounts.isVisible = false
            }
        }
    }

    private fun setupMenu() {
        binding.reviewerMenuView.apply {
            setup(lifecycle, viewModel)
            setOnMenuItemClickListener(this@ReviewerFragment)
        }
    }

    private fun setupImmersiveMode() {
        val barsToHide =
            when (Prefs.hideSystemBars) {
                HideSystemBars.NONE -> return
                HideSystemBars.STATUS_BAR -> WindowInsetsCompat.Type.statusBars()
                HideSystemBars.NAVIGATION_BAR -> WindowInsetsCompat.Type.navigationBars()
                HideSystemBars.ALL -> WindowInsetsCompat.Type.systemBars()
            }

        val window = requireActivity().window
        with(WindowInsetsControllerCompat(window, window.decorView)) {
            hide(barsToHide)
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }

        val minTopPadding =
            if (Prefs.frameStyle == FrameStyle.CARD && Prefs.toolbarPosition != ToolbarPosition.TOP) {
                8F.dp.toPx(requireContext())
            } else {
                0
            }
        val ignoreDisplayCutout = Prefs.ignoreDisplayCutout
        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { v, insets ->
            val defaultTypes = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            val typeMask =
                if (ignoreDisplayCutout) {
                    defaultTypes
                } else {
                    defaultTypes or WindowInsetsCompat.Type.displayCutout()
                }
            val bars = insets.getInsets(typeMask)
            // don't let a 'card' frame reach the top of the screen
            val topPadding = max(bars.top, minTopPadding)
            v.updatePadding(
                left = bars.left,
                top = topPadding,
                right = bars.right,
                bottom = bars.bottom,
            )
            WindowInsetsCompat.CONSUMED
        }
    }

    private fun setupToolbarPosition() {
        when (Prefs.toolbarPosition) {
            ToolbarPosition.TOP -> return
            ToolbarPosition.NONE -> binding.toolsLayout.isVisible = false
            ToolbarPosition.BOTTOM -> {
                binding.mainLayout.removeView(binding.toolsLayout)
                binding.mainLayout.addView(binding.toolsLayout)

                // Put the answer buttons inside the toolbar on big screens
                if (!isBigScreen || !Prefs.showAnswerButtons) return
                binding.bottomLayout.removeView(binding.answerArea)
                binding.toolsLayout.addView(binding.answerArea)
                binding.answerArea.updateLayoutParams<ConstraintLayout.LayoutParams> {
                    width = 0
                    matchConstraintPercentWidth = 0.6F
                    matchConstraintMaxWidth = 480.dp.toPx(requireContext())
                    topToTop = ConstraintLayout.LayoutParams.PARENT_ID
                    bottomToBottom = ConstraintLayout.LayoutParams.PARENT_ID
                    startToStart = ConstraintLayout.LayoutParams.PARENT_ID
                    endToEnd = ConstraintLayout.LayoutParams.PARENT_ID
                }
                binding.reviewerMenuView.updateLayoutParams<ConstraintLayout.LayoutParams> {
                    width = 0
                    matchConstraintPercentWidth = 0.16F
                    startToEnd = ConstraintLayout.LayoutParams.UNSET
                }
            }
        }
    }

    /**
     * Updates margins based on the possible combinations
     * of [Prefs.toolbarPosition], [Prefs.frameStyle] and `Hide answer buttons`
     */
    private fun setupMargins() {
        if (Prefs.toolbarPosition == ToolbarPosition.BOTTOM && !isBigScreen) {
            binding.bottomLayout.showDividers =
                LinearLayout.SHOW_DIVIDER_MIDDLE or LinearLayout.SHOW_DIVIDER_BEGINNING
        }
    }

    private fun setupAnswerTimer() {
        lifecycle.addObserver(viewModel.answerTimer)
        viewModel.answerTimer.state
            .onEach { state ->
                binding.timer.setup(state)
            }.launchIn(viewLifecycleOwner.lifecycleScope)
    }

    private fun setupResetProgress() {
        viewModel.resetProgressFlow.collectInViewLifecycle {
            showDialogFragment(ForgetCardsDialog())
        }
        // TODO handle 'Reset progress' in the ViewModel instead of the activity, once
        //  a mechanism of showing a progress bar if the operation takes too long is implemented
        registerOnForgetHandler { listOf(viewModel.getCardId()) }
    }

    private fun setupCheckPronunciation() {
        viewModel.voiceRecorderEnabledFlow.collectInViewLifecycle { isEnabled ->
            if (isEnabled && binding.checkPronunciationContainer.getFragment<CheckPronunciationFragment?>() == null) {
                childFragmentManager.commit {
                    add(binding.checkPronunciationContainer.id, CheckPronunciationFragment())
                }
            }
            binding.checkPronunciationContainer.isVisible = isEnabled
        }
    }

    private fun setupWhiteboard() {
        childFragmentManager.registerFragmentLifecycleCallbacks(
            object : FragmentManager.FragmentLifecycleCallbacks() {
                override fun onFragmentViewCreated(
                    fm: FragmentManager,
                    f: Fragment,
                    v: View,
                    savedInstanceState: Bundle?,
                ) {
                    if (f !is WhiteboardFragment) return
                    f.setOnScrollByListener { y ->
                        webViewLayout.scrollVerticallyBy(y)
                    }
                }
            },
            false,
        )

        viewModel.whiteboardEnabledFlow.collectInViewLifecycle { isEnabled ->
            val existingFragment = whiteboardFragment
            childFragmentManager.commit {
                if (isEnabled) {
                    if (existingFragment != null) {
                        show(existingFragment)
                    } else {
                        val newFragment = WhiteboardFragment()
                        newFragment.gestureFallbackListener = { gesture -> bindingMap.onGesture(gesture) }
                        add(R.id.web_view_container, newFragment, WhiteboardFragment::class.jvmName)
                    }
                } else {
                    existingFragment?.let { hide(it) }
                }
            }
        }
    }

    private fun setupTimebox() {
        viewModel.timeBoxReachedFlow.collectInViewLifecycle { timebox ->
            Timber.i("ReviewerFragment: Timebox reached (reps %d - secs %d)", timebox.reps, timebox.secs)

            viewModel.stopAutoAdvance()

            val minutes = (timebox.secs / 60f).roundToInt()
            val message = CollectionManager.TR.studyingCardStudiedIn(timebox.reps) + " " + CollectionManager.TR.studyingMinute(minutes)

            AlertDialog.Builder(requireContext()).show {
                setTitle(CommonString.timebox_reached_title)
                setMessage(message)
                setPositiveButton(CollectionManager.TR.studyingContinue()) { _, _ ->
                    Timber.i("ReviewerFragment: Timebox 'Continue'")
                    viewModel.onPageFinished(false)
                }
                setNegativeButton(CollectionManager.TR.studyingFinish()) { _, _ ->
                    Timber.i("ReviewerFragment: Timebox 'Finish'")
                    requireActivity().finish()
                }
                setCancelable(false)
            }
        }
    }

    private fun setupActions() {
        viewModel.actionFeedbackFlow.collectInViewLifecycle { message ->
            showSnackbar(message, duration = 500)
        }

        viewModel.editNoteTagsFlow.collectInViewLifecycle { noteId ->
            tagsDialogFactory.show(requireActivity(), noteIds = listOf(noteId))
        }

        viewModel.setDueDateFlow.collectInViewLifecycle { cardId ->
            SetDueDateDialog.show(requireActivity(), listOf(cardId))
        }

        viewModel.pageUpFlow.collectInViewLifecycle {
            webViewLayout.pageUp()
        }

        viewModel.pageDownFlow.collectInViewLifecycle {
            webViewLayout.pageDown()
        }

        val repository = StudyScreenRepository()

        viewModel.isMarkedFlow.collectInViewLifecycle { isMarked ->
            if (!repository.isMarkShownInToolbar) {
                binding.markIcon.isVisible = isMarked
            }
        }
        val flagView = binding.flagIcon
        viewModel.flagFlow.collectInViewLifecycle { flag ->
            if (!repository.isFlagShownInToolbar) {
                if (flag == Flag.NONE) {
                    flagView.isVisible = false
                } else {
                    flagView.setImageDrawable(ContextCompat.getDrawable(requireContext(), flag.drawableRes))
                    flagView.isVisible = true
                }
            }
        }
    }

    override fun onSelectedTags(
        selectedTags: List<String>,
        indeterminateTags: List<String>,
        stateFilter: CardStateFilter,
    ) = viewModel.onEditedTags(selectedTags)

    override fun onCreateWebViewClient(savedInstanceState: Bundle?): CardViewerWebViewClient =
        ReviewerWebViewClient(savedInstanceState).also { reviewerWebViewClient = it }

    override fun onCreateWebChromeClient(): CardViewerWebChromeClient = ReviewerWebChromeClient()

    private inner class ReviewerWebViewClient(
        savedInstanceState: Bundle?,
    ) : CardViewerWebViewClient(savedInstanceState) {
        // Capture the fresh WebView's scale before any pinch zoom; this includes screen density.
        private val initialScale: Float = if (!isRobolectric) webViewLayout.scale else 1F
        private var scale: Float = initialScale
        private var isScrolling: Boolean = false
        private var isScrollingJob: Job? = null
        private val gestureParser by lazy {
            GestureParser(
                scope = lifecycleScope,
                isDoubleTapEnabled = bindingMap.isBound(Gesture.DOUBLE_TAP),
            )
        }
        private var hasShownUnsupportedFeatureWarning = false

        // EPUB 画像（epubimg: スキーム）は開いている本からその場で返す。
        // それ以外は従来どおり親クラス（ViewerResourceHandler）へ委ねる。
        override fun shouldInterceptRequest(
            view: WebView?,
            request: WebResourceRequest?,
        ): WebResourceResponse? {
            val url = request?.url
            if (url != null && url.scheme == EPUB_IMAGE_SCHEME) {
                return epubImageResponse(url)
            }
            return super.shouldInterceptRequest(view, request)
        }

        /** Resets pinch zoom, leaving the viewport untouched when already at the initial scale. */
        fun resetZoom() {
            val factor = initialScale / scale
            if (abs(factor - 1f) < 0.001f) return
            // zoomBy is asynchronous. Keep _showQuestion/_showAnswer queued until the renderer
            // has reset its visual viewport, otherwise zoom completion can undo answer anchoring.
            val pageScale = initialScale / resources.displayMetrics.density
            webViewLayout.evaluateJavascript("ankidroid.waitForZoomReset($pageScale);")
            webViewLayout.zoomBy(factor.coerceIn(0.01f, 100f))
        }

        init {
            webViewLayout.setOnScrollChangeListener { _, _, _, _, _ ->
                isScrolling = true
                isScrollingJob?.cancel()
                isScrollingJob =
                    lifecycleScope.launch {
                        delay(300.milliseconds)
                        isScrolling = false
                    }
            }
        }

        fun onGesture(rawGesture: RawGesture) {
            if (isScrolling) return
            gestureParser.parse(rawGesture, scale, webViewLayout) { gesture ->
                if (gesture == null) return@parse
                Timber.v("ReviewerFragment::onGesture %s", gesture)
                // Stylus mode passes finger input through to the WebView. Whiteboard
                // bindings still take priority while the whiteboard is visible.
                if (whiteboardFragment?.takeIf { it.isVisible }?.onGesture(gesture) != true) {
                    bindingMap.onGesture(gesture)
                }
            }
        }

        override fun handleUrl(
            webView: WebView,
            url: Uri,
        ): Boolean {
            return when (url.scheme) {
                // フォーク独自機能：EPUB の段落ナビ等からの通知
                "vrepub" -> {
                    handleEpubCommand(url.toString().removePrefix("vrepub:"))
                    true
                }
                "ankidroid" -> {
                    when (url.host) {
                        "show-answer" -> viewModel.onShowAnswer()
                    }
                    true
                }
                "signal" -> {
                    if (hasShownUnsupportedFeatureWarning) return true
                    hasShownUnsupportedFeatureWarning = true
                    AlertDialog.Builder(requireContext()).show {
                        setMessage(CommonString.feature_not_supported_by_study_screen)
                        setPositiveButton(CommonString.dialog_ok) { _, _ -> }
                    }
                    true
                }
                else -> super.handleUrl(webView, url)
            }
        }

        override fun onScaleChanged(
            view: WebView?,
            oldScale: Float,
            newScale: Float,
        ) {
            super.onScaleChanged(view, oldScale, newScale)
            scale = newScale
        }

        override fun onPageFinished(
            view: WebView?,
            url: String?,
        ) {
            super.onPageFinished(view, url)
            Prefs.cardZoom.let {
                if (it == 100) return@let
                val scale = it / 100.0
                val script = """document.body.style.zoom = `$scale`;"""
                view?.evaluateJavascript(script, null)
            }
            // フォーク独自機能：トップ画面から渡された本があればここで開く
            // （組版スクリプトを含むページの読み込みが終わったこの時点なら、
            // 段落を安全に供給できる）
            pendingEpubBookId?.let { bookId ->
                pendingEpubBookId = null
                openLibraryBook(bookId)
            }
        }
    }

    private inner class ReviewerWebChromeClient : CardViewerWebChromeClient() {
        override fun onHideCustomView() {
            val barsToHide = Prefs.hideSystemBars
            if (barsToHide == HideSystemBars.NONE) {
                super.onHideCustomView()
            } else {
                val window = requireActivity().window
                (window.decorView as FrameLayout).removeView(paramView)

                val barsToShowBack =
                    when (barsToHide) {
                        HideSystemBars.STATUS_BAR -> WindowInsetsCompat.Type.navigationBars()
                        HideSystemBars.NAVIGATION_BAR -> WindowInsetsCompat.Type.statusBars()
                        HideSystemBars.ALL, HideSystemBars.NONE -> return
                    }
                with(WindowInsetsControllerCompat(window, window.decorView)) {
                    show(barsToShowBack)
                    systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                }
            }
        }
    }

    companion object {
        fun getIntent(context: Context): Intent = CardViewerActivity.getIntent(context, ReviewerFragment::class)

        /** トップ画面（デッキリスト）からライブラリ本を開くための extra。 */
        const val EXTRA_EPUB_BOOK_ID = "com.ichi2.anki.verticalreader.EPUB_BOOK_ID"

        /** ライブラリ本を開く Intent（フォーク独自機能）。 */
        fun getIntent(
            context: Context,
            epubBookId: String,
        ): Intent = getIntent(context).apply { putExtra(EXTRA_EPUB_BOOK_ID, epubBookId) }

        /** EPUB 画像の遅延取得に使うカスタムスキーム（shouldInterceptRequest で受ける）。 */
        const val EPUB_IMAGE_SCHEME = "epubimg"

        /** 章をスクリプト側へ渡すときの、1バッチあたりの文字数の目安。 */
        const val EPUB_CHAPTER_BATCH_CHARS = 600_000
    }
}
