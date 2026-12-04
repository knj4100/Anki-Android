// カード表示エリアの本文テキストを、その場で stone-engine.js で組版に置き換える
// スクリプト。カードHTML（従来レビュアー）／シェルHTML（新レビュアー）の末尾に
// 差し込まれる。設定は Kotlin 側が window.__vrConfig に埋め込む。
// 画像・音声・入力欄などを含む複雑なカードでは何もせず、通常表示のままにする。
//
// 環境は2種類:
// - 従来レビュアー: #content があり、カードごとにページが読み直される。1回だけ組版する。
//   スクロールはページ（WebView）自体に任せ、縦書きでは文書を rtl にして
//   右端起点にする（通常の横長カードと同じスクロール／ジェスチャー挙動になる）。
// - 新レビュアー: #qa があり、内容は JS で差し替えられる。元の内容は自前の
//   非表示要素（#vr-source）へ移し、#qa の可視要素は組版ビューだけにする
//   （元内容と組版結果の重複表示を防ぐ）。#qa の childList を MutationObserver
//   で監視し、差し替えのたびに組み直す。差し替えで自前要素ごと消えた場合は
//   ビューを作り直し、組版に失敗した場合は元の表示に戻す（真っ白にしない）。
//   スクロールは組版コンテナの内側だけで
//   完結させ、新レビュアーのジェスチャー判定（getScrollDirection）に
//   スクロール可能要素として認識させる。
//
// 学習中の設定変更: Kotlin 側（新レビュアーのメニュー）が
// window.__vrApplyConfig(部分設定) を呼ぶと、表示中のカードへ即時再適用する。
(function () {
  'use strict';

  var CONFIG = Object.assign(
    {
      mode: 'vertical',
      fontFamilyName: 'Zen Kaku Gothic New',
      fontFamily: '"Zen Kaku Gothic New", "Noto Sans JP", "Shippori Mincho", sans-serif',
      fontSize: 18,
      lineHeightScale: 2.0,
      letterSpacing: 0.5,
      paddingY: 32,
      paddingX: 24,
      dividesByWords: false,
      // 英数字（エンジンの latin スクリプト）の日本語に対する相対スケール。
      // 既定 0.95 はエンジン組み込みの既定値で、v5 までの見た目を維持する。
      latinScale: 0.95
    },
    window.__vrConfig || {}
  );

  var VERTICAL = CONFIG.mode === 'vertical';
  var ENABLED = CONFIG.mode === 'vertical' || CONFIG.mode === 'horizontal';

  // CSS 変数へ設定を反映する（余白・フォント・文字サイズ・行間・文字間）
  function applyCssVars() {
    var rootStyle = document.documentElement.style;
    rootStyle.setProperty('--vr-pad-y', CONFIG.paddingY + 'px');
    rootStyle.setProperty('--vr-pad-x', CONFIG.paddingX + 'px');
    rootStyle.setProperty('--vr-font-family', CONFIG.fontFamily);
    rootStyle.setProperty('--vr-font-size', CONFIG.fontSize + 'px');
    rootStyle.setProperty('--vr-line-height', String(CONFIG.lineHeightScale));
    rootStyle.setProperty('--vr-letter-spacing', CONFIG.letterSpacing + 'px');
  }
  applyCssVars();

  // 組版対象外とする要素（見つかったら通常表示にフォールバック）
  var BLOCKING_SELECTOR = [
    'img', 'video', 'audio', 'input', 'textarea', 'select', 'button',
    'iframe', 'object', 'embed', 'svg', 'canvas', 'table',
    '.replaybutton', '.soundLink', 'a.hint'
  ].join(', ');

  var BLOCK_TAGS = 'div, p, li, ul, ol, h1, h2, h3, h4, h5, h6, section, article, blockquote, hr, tr, pre';

  // 表面／裏面の区切り（<hr id="answer">）をテキスト抽出時に保持するための目印
  var ANSWER_SENTINEL = '\u0001';

  function extractText(source) {
    var clone = source.cloneNode(true);
    var own = clone.querySelector('#vr-back');
    if (own) own.remove();
    var answerMark = clone.querySelector('#answer');
    if (answerMark) {
      answerMark.replaceWith(document.createTextNode(ANSWER_SENTINEL));
    }
    var remove = clone.querySelectorAll('rt, rp, script, style');
    for (var i = 0; i < remove.length; i++) remove[i].remove();
    var brs = clone.querySelectorAll('br');
    for (var j = 0; j < brs.length; j++) {
      brs[j].replaceWith(document.createTextNode('\n'));
    }
    var blocks = clone.querySelectorAll(BLOCK_TAGS);
    for (var k = 0; k < blocks.length; k++) {
      blocks[k].insertBefore(document.createTextNode('\n'), blocks[k].firstChild);
      blocks[k].appendChild(document.createTextNode('\n'));
    }
    var text = clone.textContent || '';
    text = text.replace(/\u00A0/g, ' ');
    text = text.replace(/[ \t]+\n/g, '\n');
    text = text.replace(/\n{3,}/g, '\n\n');
    return text.trim();
  }

  function hasBlockingContent(source) {
    var clone = source.cloneNode(true);
    var own = clone.querySelector('#vr-back');
    if (own) own.remove();
    var ownSource = clone.querySelector('#vr-source');
    if (ownSource) ownSource.remove();
    return !!clone.querySelector(BLOCKING_SELECTOR);
  }

  // テキストを「表／裏のグループ × 段落」に分ける。
  // 区切り（センチネル）がなければグループは1つ。段落は空行で区切る。
  // 戻り値の配列には answerGroup（裏グループのインデックス、なければ -1）を
  // 付ける。回答表示時のスクロール位置合わせに使う。
  function splitGroups(text) {
    var groups = [];
    var answerGroup = -1;
    var parts = text.split(ANSWER_SENTINEL);
    for (var i = 0; i < parts.length; i++) {
      var paras = [];
      var rawParas = parts[i].split(/\n{2,}/);
      for (var j = 0; j < rawParas.length; j++) {
        var t = rawParas[j].trim();
        if (t) paras.push(t);
      }
      if (paras.length) {
        if (i === 1) answerGroup = groups.length;
        groups.push(paras);
      }
    }
    groups.answerGroup = answerGroup;
    return groups;
  }

  var mountStoneText = null;
  var engineFailed = false;

  // 書記素（grapheme）単位の分割。エンジン側のグリフ分割と概ね一致させる。
  function graphemeSegments(text) {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      try {
        var seg = new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text);
        return Array.from(seg, function (s) { return s.segment; });
      } catch (e) { /* フォールバックへ */ }
    }
    return Array.from(text);
  }

  // ---- EPUB の状態（新レビュアー専用） -----------------------------------
  // Kotlin 側から章（XHTML）を受け取り、段落へ分解して保持する。
  // 表示は通常のカードと同じ #qa パイプラインへ段落を供給して行う。
  var epub = null; // { title, paragraphs, index, active, chapterTitles, toc }
  var epubPendingChapters = []; // [{ html, base }] base は章ファイルの EPUB 内パス
  var epubPendingStart = null;
  // EPUB 内の画像。v13 からは画像バイト列（data URI）を先行供給せず、
  // パスの一覧だけを持ち、表示時に epubimg: スキームの URL として
  // Kotlin 側（shouldInterceptRequest）から引く。__vrEpubAddImage で
  // data URI が直接渡された場合の互換用に epubImages（パス -> data URI）
  // も残す。
  var epubImages = {};
  var epubImagePaths = {}; // パス -> true（存在する画像の集合）
  // ---- EPUB：遅延抽出の状態（v13） -------------------------------------
  // 本を開いた直後は開始位置の章だけを抽出し、残りの章は裏で順次
  // 抽出する。epub.paragraphs は「本全体の段落インデックス」で
  // 位置づけられ、未抽出の章の範囲は穴（undefined）になる。
  // 現在の段落より前の章は必ず配置済みという不変条件により、
  // epub.index は抽出の進行に影響されない本全体のインデックスで
  // あり続ける（保存位置・位置チップの分母の意味が変わらない）。
  var epubSupplyOpen = false; // Kotlin からの供給中かどうか
  var epubBookChapters = []; // 開始済みの本の章 [{ html, base }]
  var epubChapterIndexByPath = {}; // 章パス -> 章インデックス（リンク解決用）
  var epubBookToc = []; // 開始済みの本の目次
  var epubChapterData = []; // ci -> { items, idInfo, idIndex, title, placed }
  var epubChapterCounts = []; // ci -> 段落数（判明していれば数値、未抽出は null）
  var epubCoverOffset = 0; // 表紙を先頭に差し込む場合の 1
  var epubBackgroundTimer = null;
  var epubLastCountsNotifyAt = 0; // counts/ 通知の間引き用
  // 書籍 CSS（Kotlin 側が __vrEpubAddCss で渡す外部スタイルシート）と
  // 章内 <style> を簡易解釈したルール群。抽出中は epubAllRules
  // （書籍 CSS + 現在の章の <style>）がカスケードの対象になる。
  var epubCssRules = [];
  var epubCssReceiving = false;
  var epubAllRules = [];
  var epubPendingToc = null; // [{ title, chapter, fragment }]
  // 本ごとの向き指定（'vertical' | 'horizontal' | null）。EPUB 表示中は
  // 全体設定より優先される（本の指定が無ければ全体設定に従う）。
  var epubDirection = null;
  // ユーザーがその本について選んだ向き（'vertical' | 'horizontal' | null）。
  // 本の指定より優先される、本ごとの設定（保存は Kotlin 側）。
  // 本の指定とユーザーの選択は別の設定として分けて保持する。
  var epubUserDirection = null;
  // EPUB 内リンクの色：彩度を抑えたスティールブルー。Muse の UI の
  // 落ち着いたトーンを参考に選び、ライト／ダーク両背景で視認できる
  // 中明度にしてある（組版表示の spans とフォールバック表示で共用）。
  var EPUB_LINK_COLOR = '#5B84AE';
  // リンク先要素の情報と段落位置（キー: "章インデックス#フラグメント"）
  var epubIdInfo = {};
  var epubIdIndex = {};
  var epubChapterStarts = [];

  // 現在有効な組版の向き。EPUB 表示中は「ユーザーの選択（その本の
  // 設定）＞本の指定＞全体設定」の順に優先する。
  function isVertical() {
    if (epub && epub.active) {
      if (epubUserDirection) return epubUserDirection === 'vertical';
      if (epubDirection) return epubDirection === 'vertical';
    }
    return VERTICAL;
  }

  function epubNotify(detail) {
    try {
      document.dispatchEvent(new CustomEvent('vrepub-nav', { detail: detail }));
    } catch (e) { /* 通知はベストエフォート */ }
    try {
      window.location.href = 'vrepub:' + detail;
    } catch (e) { /* WebView 側で横取りされる */ }
  }

  // ---- EPUB：目次画面向けの現在位置通知 --------------------------------
  // 目次項目のうち、今表示している段落を含む（または直前にある）項目を
  // 現在位置として Kotlin 側へ知らせる（目次画面のハイライト用）。
  // 値が変わったときだけ通知する。
  var epubLastTocActive = null;

  // 目次項目が指す段落の位置。解決できなければ -1。
  function epubTocTargetParagraph(entry) {
    if (!entry) return -1;
    if (entry.fragment) {
      var byId = epubIdIndex[entry.chapter + '#' + entry.fragment];
      if (typeof byId === 'number') return byId;
    }
    if (entry.chapter != null && entry.chapter >= 0 &&
      typeof epubChapterStarts[entry.chapter] === 'number') {
      return epubChapterStarts[entry.chapter];
    }
    return -1;
  }

  function epubActiveTocIndex() {
    if (!epub || !epub.toc) return -1;
    var active = -1;
    for (var i = 0; i < epub.toc.length; i++) {
      var target = epubTocTargetParagraph(epub.toc[i]);
      if (target >= 0 && target <= epub.index) active = i;
    }
    return active;
  }

  function notifyEpubTocActive() {
    var active = epubActiveTocIndex();
    if (active === epubLastTocActive) return;
    epubLastTocActive = active;
    epubNotify('tocactive/' + active);
  }

  // ---- EPUB：書籍 CSS の簡易解釈 ----------------------------------------
  // 対応する指定は font-size / font-weight / text-emphasis / writing-mode
  // のみ。セレクタは「タグ・*・.class・#id の複合」「子孫・子などの
  // 結合子」「カンマのグループ」までを解釈する。属性セレクタと疑似
  // クラス／要素は取り除いて近似し、@ルール（@media・@page 等）は
  // 丸ごと対象外とする（黙って落とすのではなく、対応範囲として報告する）。
  function parseCssDeclarations(body) {
    var decl = {};
    body.split(';').forEach(function (part) {
      var idx = part.indexOf(':');
      if (idx < 0) return;
      var prop = part.substring(0, idx).trim().toLowerCase();
      var value = part.substring(idx + 1).trim().replace(/\s*!important\s*$/, '');
      if (!value) return;
      if (prop === 'font-size') decl.fontSize = value;
      else if (prop === 'font-weight') decl.fontWeight = value;
      else if (prop === 'writing-mode') decl.writingMode = value;
      else if (prop.indexOf('text-emphasis') === 0 && value.toLowerCase() !== 'none') {
        decl.textEmphasis = value;
      }
    });
    return (decl.fontSize != null || decl.fontWeight != null ||
      decl.writingMode != null || decl.textEmphasis != null) ? decl : null;
  }

  function parseCompoundSelector(text) {
    var c = { tag: null, id: null, classes: [] };
    var re = /(\*|[a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)/g;
    var m;
    var any = false;
    while ((m = re.exec(text)) !== null) {
      any = true;
      if (m[1]) {
        if (m[1] !== '*') c.tag = m[1].toUpperCase();
      } else if (m[2]) c.id = m[2];
      else if (m[3]) c.classes.push(m[3]);
    }
    return any ? c : null;
  }

  function parseSelector(text) {
    var cleaned = text
      .replace(/\[[^\]]*\]/g, '')
      .replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, '');
    var parts = cleaned.split(/[\s>+~]+/).filter(function (s) { return !!s; });
    if (!parts.length) return null;
    var compounds = [];
    for (var i = 0; i < parts.length; i++) {
      var c = parseCompoundSelector(parts[i]);
      if (!c) return null;
      compounds.push(c);
    }
    return compounds;
  }

  function parseCssRules(cssText) {
    var text = String(cssText).replace(/\/\*[\s\S]*?\*\//g, '');
    var rules = [];
    var i = 0;
    while (i < text.length) {
      var open = text.indexOf('{', i);
      if (open < 0) break;
      var selectorText = text.substring(i, open).trim();
      var depth = 0;
      var j = open;
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') {
          depth--;
          if (depth === 0) break;
        }
      }
      var body = text.substring(open + 1, j);
      i = j + 1;
      if (!selectorText || selectorText.charAt(0) === '@') continue;
      var decl = parseCssDeclarations(body);
      if (!decl) continue;
      var selectors = [];
      selectorText.split(',').forEach(function (s) {
        var sel = parseSelector(s);
        if (sel) selectors.push(sel);
      });
      if (selectors.length) rules.push({ selectors: selectors, decl: decl });
    }
    return rules;
  }

  function matchesCompound(el, c) {
    if (!el || el.nodeType !== 1) return false;
    if (c.tag && (el.tagName || '').toUpperCase() !== c.tag) return false;
    if (c.id && el.getAttribute('id') !== c.id) return false;
    for (var i = 0; i < c.classes.length; i++) {
      if (!el.classList || !el.classList.contains(c.classes[i])) return false;
    }
    return true;
  }

  function matchesSelector(el, compounds) {
    var idx = compounds.length - 1;
    if (!matchesCompound(el, compounds[idx])) return false;
    idx--;
    var ancestor = el.parentElement;
    while (idx >= 0 && ancestor) {
      if (matchesCompound(ancestor, compounds[idx])) idx--;
      ancestor = ancestor.parentElement;
    }
    return idx < 0;
  }

  function selectorSpecificity(compounds) {
    var ids = 0;
    var classes = 0;
    var tags = 0;
    compounds.forEach(function (c) {
      if (c.id) ids++;
      classes += c.classes.length;
      if (c.tag) tags++;
    });
    return [ids, classes, tags];
  }

  function compareSpec(a, b) {
    for (var i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
  }

  // 指定プロパティについて、カスケード（詳細度→出現順）で勝つ値を返す
  function cssCascade(el, prop, rules) {
    var best = null;
    var bestSpec = null;
    var bestOrder = -1;
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (rule.decl[prop] == null) continue;
      for (var j = 0; j < rule.selectors.length; j++) {
        if (!matchesSelector(el, rule.selectors[j])) continue;
        var spec = selectorSpecificity(rule.selectors[j]);
        if (!bestSpec || compareSpec(spec, bestSpec) > 0 ||
          (compareSpec(spec, bestSpec) === 0 && i >= bestOrder)) {
          best = rule.decl[prop];
          bestSpec = spec;
          bestOrder = i;
        }
      }
    }
    return best;
  }

  // ---- EPUB：要素の文字サイズ・太字・傍点の解決 --------------------------
  // サイズは「px 空間」で解決する（ルート 16px）。優先順位は
  // タグの既定（big/small/sup/sub）< 書籍・章 CSS < inline style。
  // 見出しはタグ倍率を下限として保証する（本文より小さくしない）。
  var HEADING_SCALE = { H1: 1.6, H2: 1.4, H3: 1.25, H4: 1.12, H5: 1.05, H6: 1.0 };
  var FONT_SIZE_KEYWORDS = {
    'xx-small': 9, 'x-small': 10, 'small': 13, 'medium': 16,
    'large': 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48
  };

  function parseFontSizeValue(raw, parentPx) {
    if (raw == null) return null;
    var s = String(raw).trim().toLowerCase();
    if (!s) return null;
    if (s === 'larger') return parentPx * 1.2;
    if (s === 'smaller') return parentPx / 1.2;
    if (FONT_SIZE_KEYWORDS[s] != null) return FONT_SIZE_KEYWORDS[s];
    var m = /^([0-9]*\.?[0-9]+)(px|pt|pc|in|cm|mm|em|rem|%|ex|ch)?$/.exec(s);
    if (!m) return null;
    var n = parseFloat(m[1]);
    switch (m[2] || 'px') {
      case 'px': return n;
      case 'pt': return n * 4 / 3;
      case 'pc': return n * 16;
      case 'in': return n * 96;
      case 'cm': return n * 96 / 2.54;
      case 'mm': return n * 96 / 25.4;
      case 'em': return n * parentPx;
      case 'rem': return n * 16;
      case '%': return parentPx * n / 100;
      case 'ex': case 'ch': return n * parentPx * 0.5;
    }
    return null;
  }

  function fontPxOf(el) {
    if (!el || el.nodeType !== 1) return 16;
    var parentPx = el.parentElement ? fontPxOf(el.parentElement) : 16;
    var tag = (el.tagName || '').toUpperCase();
    var px = null;
    if (tag === 'BIG') px = parentPx * 1.2;
    else if (tag === 'SMALL') px = parentPx / 1.2;
    else if (tag === 'SUP' || tag === 'SUB') px = parentPx * 0.75;
    var css = cssCascade(el, 'fontSize', epubAllRules);
    if (css != null) {
      var v = parseFontSizeValue(css, parentPx);
      if (v != null) px = v;
    }
    if (el.style) {
      var inline = el.style.getPropertyValue('font-size');
      if (inline) {
        var v2 = parseFontSizeValue(inline, parentPx);
        if (v2 != null) px = v2;
      }
    }
    if (px == null) px = parentPx;
    var hs = HEADING_SCALE[tag];
    if (hs) px = Math.max(px, parentPx * hs);
    return px;
  }

  function fontWeightIsBold(value) {
    var s = String(value).trim().toLowerCase();
    if (s === 'bold' || s === 'bolder') return true;
    var n = parseFloat(s);
    return !isNaN(n) && n >= 600;
  }

  function boldOf(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      var tag = (node.tagName || '').toUpperCase();
      if (tag === 'B' || tag === 'STRONG' || tag === 'TH' || HEADING_SCALE[tag]) return true;
      var w = null;
      if (node.style) {
        var inline = node.style.getPropertyValue('font-weight');
        if (inline) w = inline;
      }
      if (w == null) w = cssCascade(node, 'fontWeight', epubAllRules);
      if (w != null) return fontWeightIsBold(w);
      node = node.parentElement;
    }
    return false;
  }

  function emphasisOf(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      var styleAttr = (node.getAttribute && node.getAttribute('style')) || '';
      if (/text-emphasis/.test(styleAttr) &&
        !/text-emphasis[a-z-]*\s*:\s*none/.test(styleAttr)) return true;
      if (cssCascade(node, 'textEmphasis', epubAllRules) != null) return true;
      node = node.parentElement;
    }
    return false;
  }

  // <a> のリンク先を（章インデックス, フラグメント）へ解決する。
  // 外部 URL と、本の章に含まれないファイルへのリンクは対象外（null）。
  function epubLinkTarget(a, baseDir, chapterIndex, chapterIndexByPath) {
    var href = a.getAttribute('href');
    if (!href) return null;
    if (/^(https?:|mailto:|tel:|javascript:|data:)/i.test(href)) return null;
    var hashIdx = href.indexOf('#');
    var pathPart = hashIdx >= 0 ? href.substring(0, hashIdx) : href;
    var fragment = hashIdx >= 0 ? href.substring(hashIdx + 1) : '';
    try { fragment = decodeURIComponent(fragment); } catch (e) { /* そのまま */ }
    var chapter = chapterIndex;
    if (pathPart) {
      var resolved = resolveEpubPath(baseDir, pathPart);
      if (chapterIndexByPath[resolved] == null) return null;
      chapter = chapterIndexByPath[resolved];
    }
    var type = a.getAttribute('epub:type') || '';
    return { chapter: chapter, fragment: fragment, noteref: /noteref/.test(type) };
  }

  // ---- EPUB：章（XHTML）から段落を取り出す -------------------------------
  // 段落候補の構造セレクタ。ul/ol を含めることで、リストは項目（li）
  // ごとではなくリスト全体が1つの表示単位になる（li は親の ul/ol に
  // 内包されるため候補から外れ、リストの走査でまとめて拾われる）。
  var EPUB_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure, ul, ol';
  var EPUB_SKIP_TAGS = {
    TABLE: 1, SCRIPT: 1, STYLE: 1, HR: 1, VIDEO: 1, AUDIO: 1
  };

  function escapeChapterText(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // 段落要素を、テキストと ruby/rt/rp/br だけの最小 HTML へ整形する
  // （インライン要素は中身のテキストを残す。画像は呼び出し側で扱う）。
  function sanitizeChapterNode(node) {
    var out = '';
    var children = node.childNodes;
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 3) {
        out += escapeChapterText(child.textContent);
      } else if (child.nodeType === 1) {
        var tag = (child.tagName || '').toUpperCase();
        if (tag === 'BR') {
          out += '<br>';
        } else if (tag === 'IMG' || tag === 'SVG' || tag === 'IMAGE') {
          // 画像は splitBlockSegments 側で画像ブロックとして扱う
        } else if (EPUB_SKIP_TAGS[tag]) {
          // 表などは対象外（テキストのみ）
        } else if (tag === 'RUBY' || tag === 'RT' || tag === 'RP') {
          out += '<' + tag.toLowerCase() + '>' + sanitizeChapterNode(child) +
            '</' + tag.toLowerCase() + '>';
        } else {
          out += sanitizeChapterNode(child);
        }
      }
    }
    return out;
  }

  // ---- EPUB：画像の解決 ---------------------------------------------------
  // 章ファイルのあるディレクトリを起点に、画像の href を EPUB 内の
  // 絶対パスへ解決する（Kotlin 側 EpubReader.resolvePath と同じ規則）。
  function epubChapterDir(chapterPath) {
    if (!chapterPath) return '';
    var i = chapterPath.lastIndexOf('/');
    return i >= 0 ? chapterPath.substring(0, i) : '';
  }

  function resolveEpubPath(baseDir, href) {
    var clean = String(href).split('#')[0];
    try { clean = decodeURIComponent(clean); } catch (e) { /* そのまま使う */ }
    var joined = clean.charAt(0) === '/'
      ? clean.substring(1)
      : (baseDir ? baseDir + '/' + clean : clean);
    var parts = [];
    joined.split('/').forEach(function (part) {
      if (part === '' || part === '.') return;
      if (part === '..') {
        if (parts.length) parts.pop();
        return;
      }
      parts.push(part);
    });
    return parts.join('/');
  }

  // 画像の参照先（img の src、なければ srcset の先頭候補）
  function epubImgSrc(img) {
    var src = img.getAttribute('src');
    if (!src) {
      var srcset = img.getAttribute('srcset');
      if (srcset) src = srcset.split(',')[0].trim().split(/\s+/)[0];
    }
    return src || null;
  }

  // SVG ラッパー内の image 要素の参照先（全ページ図版でよくある形）
  function epubSvgSrc(svg) {
    var image = svg.querySelector ? svg.querySelector('image') : null;
    if (!image) return null;
    return image.getAttribute('href') || image.getAttribute('xlink:href');
  }

  // 画像の URL（epubimg: スキーム）。Kotlin 側が
  // shouldInterceptRequest で受けて、その場で EPUB から取り出す。
  function epubImageUrl(path) {
    return 'epubimg:///' + path.split('/').map(function (part) {
      return encodeURIComponent(part);
    }).join('/');
  }

  // 参照を画像 URL へ解決する。解決できなければ null（その画像だけ落とす）。
  function lookupEpubImage(baseDir, src) {
    if (!src) return null;
    var path = resolveEpubPath(baseDir, src);
    if (epubImages[path]) return epubImages[path];
    if (epubImagePaths[path]) return epubImageUrl(path);
    return null;
  }

  function chapterTextOnly(clean) {
    return clean.replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .trim();
  }

  // ブロック要素の内容を文書順に走査し、画像の位置で分割して
  // テキスト段落 {html} と画像 {image} の並びにする。段落の途中に
  // 画像があれば、その位置で段落が分かれて間に画像が入る。
  // 解決できない画像はその画像だけを落とし、前後の文はつながったまま残る。
  // テキストは（サイズ倍率・太字・傍点・リンク）の文脈が等しいランに
  // まとめ、文脈が付いたランは目印 span（data-vr-*）で包んで段落 HTML に
  // 埋め込む。extractEpubGroups がそれを読んでブロックへ反映する。
  var epubBasePx = 16;

  function clampScale(x) {
    var r = Math.round(x * 1000) / 1000;
    return Math.min(2.5, Math.max(0.6, r));
  }

  function splitBlockSegments(el, baseDir, chapterIndex, chapterIndexByPath) {
    var items = [];
    var runs = [];
    var cur = null;
    // リスト項目の区切り用：2つ目以降の li の前に改行を入れる
    // （リスト全体を1つの表示単位にまとめ、項目は改行で区切る）
    var listItemSeen = false;
    function sameCtx(a, b) {
      return a.scale === b.scale && a.bold === b.bold &&
        a.emph === b.emph && a.link === b.link;
    }
    function pushRun(kind, value, ctx) {
      if (cur && cur.kind === kind && sameCtx(cur.ctx, ctx)) {
        if (kind === 'text') cur.text += value;
        else cur.html += value;
        return;
      }
      cur = kind === 'text'
        ? { kind: kind, text: value, html: '', ctx: ctx }
        : { kind: kind, text: '', html: value, ctx: ctx };
      runs.push(cur);
    }
    function serializeRun(r) {
      var inner = r.kind === 'html' ? r.html : escapeChapterText(r.text);
      var c = r.ctx;
      if (!c || (c.scale === 1 && !c.bold && !c.emph && !c.link)) return inner;
      var attrs = '';
      if (c.scale !== 1) attrs += ' data-vr-scale="' + c.scale + '"';
      if (c.bold) attrs += ' data-vr-bold="1"';
      if (c.emph) attrs += ' data-vr-emph="1"';
      if (c.link) {
        attrs += ' data-vr-link="' + encodeURIComponent(JSON.stringify(c.link)) + '"';
      }
      return '<span' + attrs + '>' + inner + '</span>';
    }
    function flushText() {
      if (!runs.length) return;
      var html = runs.map(serializeRun).join('');
      runs = [];
      cur = null;
      if (chapterTextOnly(html)) items.push({ html: html });
    }
    function emitImage(src) {
      var dataUri = lookupEpubImage(baseDir, src);
      if (!dataUri) return;
      flushText();
      items.push({ image: dataUri });
    }
    function elementCtx(node, link) {
      return {
        scale: clampScale(fontPxOf(node) / epubBasePx),
        bold: boldOf(node),
        emph: emphasisOf(node),
        link: link || null
      };
    }
    function walkChildren(node, ctx) {
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) {
        walk(children[i], ctx);
      }
    }
    function walk(node, ctx) {
      if (node.nodeType === 3) {
        // リスト直下の空白だけのテキスト（項目間の改行・インデント）は
        // 項目区切りの改行と重なって段落分割を起こすため読み飛ばす
        var parentTag = node.parentNode && (node.parentNode.tagName || '').toUpperCase();
        if ((parentTag === 'UL' || parentTag === 'OL') && !/\S/.test(node.textContent)) return;
        pushRun('text', node.textContent, ctx);
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = (node.tagName || '').toUpperCase();
      if (tag === 'BR') {
        pushRun('html', '<br>', ctx);
      } else if (tag === 'LI') {
        // リスト項目：2つ目以降は前に改行を入れ、項目ごとに
        // 行（縦書きでは列）が変わるようにする。入れ子のリストの
        // 項目も文書順のまま同じ規則で区切る。
        if (listItemSeen) pushRun('html', '<br>', ctx);
        listItemSeen = true;
        walkChildren(node, elementCtx(node, ctx.link));
      } else if (tag === 'IMG') {
        emitImage(epubImgSrc(node));
      } else if (tag === 'SVG') {
        emitImage(epubSvgSrc(node));
      } else if (tag === 'IMAGE') {
        emitImage(node.getAttribute('href') || node.getAttribute('xlink:href'));
      } else if (tag === 'RUBY' || tag === 'RT' || tag === 'RP') {
        pushRun('html', '<' + tag.toLowerCase() + '>' + sanitizeChapterNode(node) +
          '</' + tag.toLowerCase() + '>', ctx);
      } else if (EPUB_SKIP_TAGS[tag]) {
        // 表・スクリプトなどは対象外
      } else {
        var childCtx = elementCtx(node, ctx.link);
        if (tag === 'A') {
          var target = epubLinkTarget(node, baseDir, chapterIndex, chapterIndexByPath);
          if (target) childCtx.link = target;
        }
        walkChildren(node, childCtx);
      }
    }
    walkChildren(el, elementCtx(el, null));
    flushText();
    return items;
  }

  // 段落候補になる要素かどうか（従来の抽出と同じ規則）
  function isEpubCandidate(el) {
    if (el.tagName === 'DIV') {
      // ブロック要素を含む div、ブロック要素内の div、div を含む div は
      // 対象にしない（最も内側の div だけが段落候補になる）
      if (el.closest(EPUB_BLOCK_SELECTOR)) return false;
      if (el.querySelector(EPUB_BLOCK_SELECTOR)) return false;
      if (el.querySelector('div')) return false;
      return true;
    }
    // ブロック要素に内包されるものは外側の要素で拾う
    if (el.parentElement && el.parentElement.closest(EPUB_BLOCK_SELECTOR)) return false;
    return true;
  }

  // フォールバック抽出：ブロック候補に1つも当たらない章（section や
  // body 直下にテキストだけがある本など）でも、本文テキストを段落に
  // 分けて拾う。表・スクリプト・スタイルは対象外（従来の候補規則と
  // 同じ）。リンク先の idIndex は作らない（その章へのリンクは章先頭
  // へ跳ぶ扱いになる）。
  function fallbackChapterItems(doc) {
    try {
      var clone = doc.body.cloneNode(true);
      clone.querySelectorAll('script, style, table').forEach(function (el) {
        el.remove();
      });
      var blocks = clone.querySelectorAll(BLOCK_TAGS);
      for (var i = 0; i < blocks.length; i++) {
        blocks[i].insertBefore(doc.createTextNode('\n'), blocks[i].firstChild);
        blocks[i].appendChild(doc.createTextNode('\n'));
      }
      var text = (clone.textContent || '').replace(/\u00A0/g, ' ');
      var items = [];
      text.split(/\n{2,}/).forEach(function (part) {
        var t = part.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
        if (t) items.push({ html: escapeChapterText(t) });
      });
      return items;
    } catch (e) {
      return [];
    }
  }

  // 章を段落へ分解する。戻り値は { items, firstHeading, idInfo, idIndex }。
  // idInfo/idIndex はリンク先（id 属性つき要素）の本文テキストと、その
  // 要素を含む段落の章内インデックス（脚注ポップアップ・本文内ジャンプ用）。
  function extractParagraphsFromChapter(chapter, chapterIndex, chapterIndexByPath) {
    var html = typeof chapter === 'string' ? chapter : chapter.html;
    var baseDir = epubChapterDir(typeof chapter === 'string' ? '' : chapter.base);
    var doc = new DOMParser().parseFromString(html, 'text/html');
    if (!doc || !doc.body) return { items: [], firstHeading: null, idInfo: {}, idIndex: {} };
    // カスケード対象は「書籍 CSS + この章の <style>」
    var chapterCss = '';
    doc.querySelectorAll('style').forEach(function (s) {
      chapterCss += (s.textContent || '') + '\n';
    });
    epubAllRules = epubCssRules.concat(parseCssRules(chapterCss));
    try {
      epubBasePx = fontPxOf(doc.body) || 16;
    } catch (e) {
      epubBasePx = 16;
    }
    var candidates = [];
    doc.body.querySelectorAll(EPUB_BLOCK_SELECTOR + ', div').forEach(function (el) {
      if (isEpubCandidate(el)) candidates.push(el);
    });
    var candidateSet = new Set(candidates);
    var firstHeading = null;
    for (var ci = 0; ci < candidates.length; ci++) {
      var ctag = (candidates[ci].tagName || '').toUpperCase();
      if (ctag === 'H1' || ctag === 'H2') {
        var htext = (candidates[ci].textContent || '').replace(/\s+/g, ' ').trim();
        if (htext) {
          firstHeading = htext.slice(0, 80);
          break;
        }
      }
    }
    var idInfo = {};
    doc.body.querySelectorAll('[id]').forEach(function (el) {
      var key = chapterIndex + '#' + el.getAttribute('id');
      if (!(key in idInfo)) {
        idInfo[key] = {
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400),
          tag: (el.tagName || '').toUpperCase()
        };
      }
    });
    var consumed = new Set();
    function markConsumed(el) {
      consumed.add(el);
      el.querySelectorAll('*').forEach(function (d) { consumed.add(d); });
    }
    var items = [];
    var idIndex = {};
    function recordIds(el, itemIndex) {
      var targets = [el];
      el.querySelectorAll('[id]').forEach(function (d) { targets.push(d); });
      targets.forEach(function (t) {
        var id = t.getAttribute && t.getAttribute('id');
        if (!id) return;
        var key = chapterIndex + '#' + id;
        if (!(key in idIndex)) idIndex[key] = itemIndex;
      });
    }
    // 文書順に走査する。候補ブロックはセグメント化し、候補の外にある
    // 画像（ブロック要素に包まれていないもの）はその位置で拾う。
    doc.body.querySelectorAll('*').forEach(function (el) {
      if (consumed.has(el)) return;
      var tag = (el.tagName || '').toUpperCase();
      if (candidateSet.has(el)) {
        recordIds(el, items.length);
        splitBlockSegments(el, baseDir, chapterIndex, chapterIndexByPath)
          .forEach(function (item) { items.push(item); });
        markConsumed(el);
      } else if (tag === 'IMG') {
        var dataUri = lookupEpubImage(baseDir, epubImgSrc(el));
        if (dataUri) items.push({ image: dataUri });
      } else if (tag === 'SVG') {
        var svgUri = lookupEpubImage(baseDir, epubSvgSrc(el));
        if (svgUri) {
          items.push({ image: svgUri });
          markConsumed(el);
        }
      } else if (el.getAttribute && el.getAttribute('id')) {
        // 候補の外にある id つき要素（section 等）は次の段落を指す
        recordIds(el, items.length);
      }
    });
    if (!items.length) {
      // 候補に当たらない章はテキストから拾う（それでも0件なら
      // 呼び出し側で error/empty になる）
      items = fallbackChapterItems(doc);
    }
    return { items: items, firstHeading: firstHeading, idInfo: idInfo, idIndex: idIndex };
  }

  function isBlankGlyph(g) {
    return g === ' ' || g === '\t' || g === '\n' || g === '　';
  }

  // EPUB 段落要素から、ルビ情報と書式文脈（サイズ倍率・太字・傍点・
  // リンク）を保持してグループを取り出す。基底テキストの書記素位置で
  // 範囲を記録する（エンジンの runs は改行を除く書記素と 1:1 に対応
  // する）。戻り値: { groups, extras }。extras は平坦化したブロック順に
  // 対応し、{ scale, bold, rubies, emphases, links } を持つ。
  function extractEpubGroups(container) {
    var glyphs = [];
    var gScales = [];
    var gBolds = [];
    var gEmphs = [];
    var gLinks = [];
    var rubyGroups = [];
    var glyphCount = 0;
    function appendText(s, ctx) {
      var parts = graphemeSegments(s.replace(/\u00A0/g, ' '));
      for (var i = 0; i < parts.length; i++) {
        glyphs.push(parts[i]);
        gScales.push(ctx.scale);
        gBolds.push(ctx.bold);
        gEmphs.push(ctx.emph);
        gLinks.push(ctx.link);
      }
      glyphCount += parts.length;
    }
    function pushGlyph(g, ctx) {
      glyphs.push(g);
      gScales.push(ctx.scale);
      gBolds.push(ctx.bold);
      gEmphs.push(ctx.emph);
      gLinks.push(ctx.link);
      glyphCount++;
    }
    function walk(node, ctx) {
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child.nodeType === 3) {
          appendText(child.textContent, ctx);
        } else if (child.nodeType === 1) {
          var tag = child.tagName;
          if (tag === 'BR') {
            pushGlyph('\n', ctx);
          } else if (tag === 'RUBY') {
            var base = '';
            var reading = '';
            var rc = child.childNodes;
            for (var j = 0; j < rc.length; j++) {
              var part = rc[j];
              if (part.nodeType === 1 && part.tagName === 'RT') {
                reading += part.textContent;
              } else if (part.nodeType === 1 && part.tagName === 'RP') {
                // 読みの括弧は落とす
              } else {
                base += part.textContent;
              }
            }
            var start = glyphCount;
            appendText(base, ctx);
            if (reading && glyphCount > start) {
              rubyGroups.push({ start: start, end: glyphCount, reading: reading });
            }
          } else if (tag === 'RT' || tag === 'RP') {
            // 単独の rt/rp は読みとして扱わない
          } else if (tag === 'SPAN') {
            var childCtx = {
              scale: ctx.scale, bold: ctx.bold, emph: ctx.emph, link: ctx.link
            };
            var scaleAttr = child.getAttribute('data-vr-scale');
            if (scaleAttr) {
              var parsed = parseFloat(scaleAttr);
              if (!isNaN(parsed)) childCtx.scale = clampScale(parsed);
            }
            if (child.getAttribute('data-vr-bold')) childCtx.bold = true;
            if (child.getAttribute('data-vr-emph')) childCtx.emph = true;
            var linkAttr = child.getAttribute('data-vr-link');
            if (linkAttr) {
              try {
                childCtx.link = JSON.parse(decodeURIComponent(linkAttr));
              } catch (e) { /* リンクとして扱わない */ }
            }
            walk(child, childCtx);
          } else {
            walk(child, ctx);
          }
        }
      }
    }
    walk(container, { scale: 1, bold: false, emph: false, link: null });
    // 段落分割（空行区切り）を書記素空間で行い、範囲を各段落へ移す
    var paras = [];
    var cur = [];
    var curStart = 0;
    function flushPara() {
      var s = 0;
      var e = cur.length;
      while (s < e && isBlankGlyph(cur[s])) s++;
      while (e > s && isBlankGlyph(cur[e - 1])) e--;
      if (e > s) {
        paras.push({ start: curStart + s, end: curStart + e, text: cur.slice(s, e).join('') });
      }
      cur = [];
    }
    for (var k = 0; k < glyphs.length; k++) {
      var g = glyphs[k];
      if (g === '\n') {
        var m = k + 1;
        while (m < glyphs.length && (glyphs[m] === ' ' || glyphs[m] === '\t')) m++;
        if (m < glyphs.length && glyphs[m] === '\n') {
          flushPara();
          k = m; // 2つ目の改行まで進める
          continue;
        }
      }
      if (!cur.length) curStart = k;
      cur.push(g);
    }
    flushPara();
    // 段落内を文脈が等しいランに分け、各ランを1ブロックにする
    var blockTexts = [];
    var extras = [];
    paras.forEach(function (p) {
      var pRubies = rubyGroups
        .filter(function (rg) { return rg.start >= p.start && rg.end <= p.end; })
        .map(function (rg) {
          return { start: rg.start - p.start, end: rg.end - p.start, reading: rg.reading };
        });
      var len = p.end - p.start;
      var i = 0;
      while (i < len) {
        var gi = p.start + i;
        var j = i + 1;
        while (j < len) {
          var gj = p.start + j;
          if (gScales[gj] !== gScales[gi] || gBolds[gj] !== gBolds[gi] ||
            gEmphs[gj] !== gEmphs[gi] || gLinks[gj] !== gLinks[gi]) break;
          j++;
        }
        // ラン内のルビ・傍点・リンク範囲（ラン相対）
        var rubies = pRubies
          .filter(function (rg) { return rg.start >= i && rg.end <= j; })
          .map(function (rg) {
            return { start: rg.start - i, end: rg.end - i, reading: rg.reading };
          });
        var emphases = [];
        var links = [];
        var t = i;
        while (t < j) {
          if (gEmphs[p.start + t]) {
            var es = t;
            while (t < j && gEmphs[p.start + t]) t++;
            emphases.push({ start: es - i, end: t - i });
          } else {
            t++;
          }
        }
        t = i;
        while (t < j) {
          var linkObj = gLinks[p.start + t];
          if (linkObj) {
            var ls = t;
            while (t < j && gLinks[p.start + t] === linkObj) t++;
            links.push({ start: ls - i, end: t - i, link: linkObj });
          } else {
            t++;
          }
        }
        blockTexts.push(glyphs.slice(gi, p.start + j).join(''));
        extras.push({
          scale: gScales[gi],
          bold: gBolds[gi],
          rubies: rubies.length ? rubies : null,
          emphases: emphases.length ? emphases : null,
          links: links.length ? links : null
        });
        i = j;
      }
    });
    return { groups: [blockTexts], extras: extras };
  }

  function loadEngine() {
    var bundleSource = document.getElementById('stone-bundle').textContent;
    return import(URL.createObjectURL(new Blob([bundleSource], { type: 'text/javascript' })))
      .then(function (engine) {
        mountStoneText = engine.mountStoneText;
      })
      .catch(function () {
        engineFailed = true;
      });
  }

  // フォールバック表示用：リンク範囲を色付け span（.vr-link）で包んだ
  // HTML を作る。範囲は書記素位置なので、書記素単位に走査して組み立てる。
  function fallbackHtmlWithLinks(text, links) {
    var segs = graphemeSegments(text);
    var linkAt = {};
    links.forEach(function (r) {
      for (var i = r.start; i < r.end && i < segs.length; i++) linkAt[i] = true;
    });
    var out = '';
    var open = false;
    segs.forEach(function (g, i) {
      var inLink = !!linkAt[i];
      if (inLink && !open) { out += '<span class="vr-link">'; open = true; }
      if (!inLink && open) { out += '</span>'; open = false; }
      out += escapeChapterText(g);
    });
    if (open) out += '</span>';
    return out;
  }

  // 1段落分の DOM（フォールバック表示＋エンジン描画先）
  // extra（EPUB のみ）: { scale, bold, rubies, emphases, links }
  function buildBlock(text, extra) {
    var blockEl = document.createElement('div');
    blockEl.className = 'vr-block';
    var fallback = document.createElement('div');
    fallback.className = 'vr-fallback';
    if (extra && extra.links && extra.links.length) {
      // リンク範囲はフォールバック表示でも色で分かるようにする
      fallback.innerHTML = fallbackHtmlWithLinks(text, extra.links);
    } else {
      fallback.textContent = text;
    }
    var stone = document.createElement('div');
    stone.className = 'vr-stone';
    stone.setAttribute('aria-hidden', 'true');
    blockEl.appendChild(fallback);
    blockEl.appendChild(stone);
    return {
      el: blockEl, fallback: fallback, stone: stone, text: text, handle: null,
      lastLayout: null,
      rubyGroups: extra && extra.rubies ? extra.rubies : null,
      scale: extra && extra.scale ? extra.scale : 1,
      bold: !!(extra && extra.bold),
      emphases: extra && extra.emphases ? extra.emphases : null,
      links: extra && extra.links ? extra.links : null
    };
  }

  function showFallback(block) {
    block.fallback.classList.remove('vr-visually-hidden');
  }
  function showStone(block) {
    block.fallback.classList.add('vr-visually-hidden');
  }

  function destroyBlock(block) {
    if (block.handle) {
      try { block.handle.destroy(); } catch (ignored) {}
      block.handle = null;
    }
  }

  // コンテナ全体の状態（環境ごとに1つ）
  function createView(envClass) {
    var back = document.createElement('div');
    back.id = 'vr-back';
    back.className = envClass + (isVertical() ? ' vr-mode-vertical' : ' vr-mode-horizontal');
    var flow = document.createElement('div');
    flow.id = 'vr-flow';
    flow.className = isVertical() ? 'vr-vertical' : 'vr-horizontal';
    flow.setAttribute('role', 'region');
    flow.setAttribute('aria-label', 'カードのテキスト');
    var wrap = document.createElement('div');
    wrap.className = 'vr-wrap';
    flow.appendChild(wrap);
    back.appendChild(flow);
    return { back: back, flow: flow, wrap: wrap, blocks: [], groups: [], renderQueued: false, pendingScrollReset: false, answerBlock: null };
  }

  // モード切替時にビューのクラス（方向）を現在の設定へ合わせる
  function syncViewMode(view) {
    view.back.className = view.back.className.replace(/vr-mode-(vertical|horizontal)/, isVertical() ? 'vr-mode-vertical' : 'vr-mode-horizontal');
    view.flow.className = isVertical() ? 'vr-vertical' : 'vr-horizontal';
  }

  // 内容が差し替わった直後の描画でのみ、スクロール位置を表示の先頭へ戻す
  // （回答表示で表側のスクロール位置を引き継がないため）。リサイズ起因の
  // 再描画では位置を保持する。組版確定後にもう一度適用し、ブラウザの
  // スクロールアンカーによるずれを打ち消す。
  // 回答表示（裏ブロックがある場合）は、裏ブロックの開始位置が表示の
  // 先頭に来るよう合わせる（縦書き＝裏ブロックの開始が右端、横書き＝
  // 裏ブロックの先頭が上）。裏ブロックがなければ従来どおり先頭へ。
  function resetScrollToStart(view) {
    var answerEl = view.answerBlock;
    if (answerEl && view.flow.contains(answerEl)) {
      var flowRect = view.flow.getBoundingClientRect();
      var rect = answerEl.getBoundingClientRect();
      if (isVertical()) {
        // 裏ブロック右端の読み座標（フロー右端からの距離）まで進める
        var pos = -view.flow.scrollLeft + (flowRect.right - rect.right);
        var max = Math.max(0, view.flow.scrollWidth - view.flow.clientWidth);
        view.flow.scrollLeft = -Math.min(Math.max(pos, 0), max);
      } else {
        var top = view.flow.scrollTop + (rect.top - flowRect.top);
        var maxV = Math.max(0, view.flow.scrollHeight - view.flow.clientHeight);
        view.flow.scrollTop = Math.min(Math.max(top, 0), maxV);
      }
      return;
    }
    if (isVertical()) {
      view.flow.scrollLeft = 0;
    } else {
      view.flow.scrollTop = 0;
    }
  }
  function applyPendingScrollReset(view) {
    if (!view.pendingScrollReset) return;
    resetScrollToStart(view);
    requestAnimationFrame(function () {
      if (view.pendingScrollReset) {
        resetScrollToStart(view);
        view.pendingScrollReset = false;
      }
    });
  }

  // ルビ（案3）：エンジンが返すグリフ単位のレイアウト情報を使い、読みを
  // 組版結果の上に自前で重ねる。エンジン側は <rt> を組まないため、
  // EPUB 段落については抽出時にルビ範囲（グリフ位置）を保持しておく。
  function drawRuby(block) {
    var old = block.stone.querySelector('.vr-ruby-layer');
    if (old) old.remove();
    if (!block.rubyGroups || !block.rubyGroups.length || !block.lastLayout) return;
    var glyphs = [];
    block.lastLayout.runs.forEach(function (run) {
      if (!run.isNewline) glyphs.push(run);
    });
    var layer = document.createElement('div');
    layer.className = 'vr-ruby-layer';
    // ルビの大きさと列ピッチは、そのブロック自身の文字サイズ基準
    // （見出し内では見出しサイズの半分になる）
    var blockFontSize = CONFIG.fontSize * (block.scale || 1);
    var rubySize = blockFontSize * 0.5;
    block.rubyGroups.forEach(function (group) {
      var runs = glyphs.slice(group.start, group.end);
      if (!runs.length) return;
      var readingChars = graphemeSegments(group.reading);
      if (!readingChars.length) return;
      // 列（行）をまたぐ場合は列ごとに分割し、読みを按分する
      var segments = [];
      var current = [runs[0]];
      for (var i = 1; i < runs.length; i++) {
        if (runs[i].line === current[current.length - 1].line) {
          current.push(runs[i]);
        } else {
          segments.push(current);
          current = [runs[i]];
        }
      }
      segments.push(current);
      var allocated = 0;
      segments.forEach(function (seg, si) {
        var take = si === segments.length - 1
          ? readingChars.length - allocated
          : Math.round(readingChars.length * seg.length / runs.length);
        var segReading = readingChars.slice(allocated, allocated + Math.max(take, 0));
        allocated += segReading.length;
        placeRubySegment(layer, seg, segReading, rubySize, blockFontSize);
      });
    });
    block.stone.appendChild(layer);
  }

  function placeRubySegment(layer, seg, chars, rubySize, blockFontSize) {
    var first = seg[0].frame;
    var last = seg[seg.length - 1].frame;
    var i, span, cell, center;
    if (isVertical()) {
      // 読みは本文列の右側（列間スペースの中央）に置く
      var pitch = blockFontSize * CONFIG.lineHeightScale;
      center = first.x + first.width + (pitch - first.width) / 2;
      span = (last.y + last.height) - first.y;
      cell = span / chars.length;
      for (i = 0; i < chars.length; i++) {
        addRubyChar(layer, chars[i], center, first.y + cell * (i + 0.5), rubySize);
      }
    } else {
      center = first.y - rubySize * 0.62;
      span = (last.x + last.width) - first.x;
      cell = span / chars.length;
      for (i = 0; i < chars.length; i++) {
        addRubyChar(layer, chars[i], first.x + cell * (i + 0.5), center, rubySize);
      }
    }
  }

  function addRubyChar(layer, ch, x, y, size) {
    var span = document.createElement('span');
    span.className = 'vr-ruby-char';
    span.textContent = ch;
    span.style.left = x + 'px';
    span.style.top = y + 'px';
    span.style.fontSize = size + 'px';
    layer.appendChild(span);
  }

  // 傍点：ルビと同じ仕組み（エンジンのグリフ座標）で、対象グリフの
  // そばに点を自前描画する。縦書きでは列の右側（ルビと同じ側）、
  // 横書きでは行の上に置く。ルビと重なる場合は重なって表示される。
  function drawEmphasis(block) {
    var old = block.stone.querySelector('.vr-emphasis-layer');
    if (old) old.remove();
    if (!block.emphases || !block.emphases.length || !block.lastLayout) return;
    var glyphs = [];
    block.lastLayout.runs.forEach(function (run) {
      if (!run.isNewline) glyphs.push(run);
    });
    var layer = document.createElement('div');
    layer.className = 'vr-emphasis-layer';
    var fontSize = CONFIG.fontSize * (block.scale || 1);
    var dot = Math.max(3, fontSize * 0.16);
    var pitch = fontSize * CONFIG.lineHeightScale;
    var vertical = isVertical();
    block.emphases.forEach(function (range) {
      for (var i = range.start; i < range.end; i++) {
        var run = glyphs[i];
        if (!run) continue;
        var f = run.frame;
        var span = document.createElement('span');
        span.className = 'vr-emphasis-dot';
        var cx;
        var cy;
        if (vertical) {
          cx = f.x + f.width + (pitch - f.width) / 2;
          cy = f.y + f.height / 2;
        } else {
          cx = f.x + f.width / 2;
          cy = f.y - fontSize * 0.35;
        }
        span.style.left = cx + 'px';
        span.style.top = cy + 'px';
        span.style.width = dot + 'px';
        span.style.height = dot + 'px';
        layer.appendChild(span);
      }
    });
    block.stone.appendChild(layer);
  }

  function renderView(view) {
    if (view.renderQueued) return;
    view.renderQueued = true;
    requestAnimationFrame(async function () {
      view.renderQueued = false;
      try {
        // フォールバック表示でもブロックの倍率・太字が効くようにする
        view.blocks.forEach(function (block) {
          block.fallback.style.fontSize = (CONFIG.fontSize * (block.scale || 1)) + 'px';
          block.fallback.style.fontWeight = block.bold ? '700' : '';
        });
        if (!mountStoneText) {
          view.blocks.forEach(showFallback);
          return;
        }
        var sample = view.blocks.map(function (b) { return b.text; }).join('').slice(0, 200);
        try {
          // Canvas計測の前にフォント読み込みを待つ（PoCと同じ手順）。
          // 応答が返らない端末でも止まらないよう、待ちには上限を設ける。
          await Promise.race([
            document.fonts.load(CONFIG.fontSize + 'px "' + CONFIG.fontFamilyName + '"', sample || 'あ'),
            new Promise(function (resolve) { setTimeout(resolve, 300); })
          ]);
        } catch (e) { /* 端末フォントで継続 */ }
        var vertical = isVertical();
        var height = view.flow.clientHeight;
        // 高さの差し引きは、最も大きいブロックの文字サイズ基準にする
        var maxScale = 1;
        view.blocks.forEach(function (b) {
          if (b.scale && b.scale > maxScale) maxScale = b.scale;
        });
        if (vertical) {
          // 縦書きの安全マージン：エンジンはグリフのフレームが渡した高さに
          // 収まるよう列を組むが、実際の描画は baseline（frame の上端 +
          // fontSize - 0.12em。0.12 はエンジン内蔵の descent 比率）から
          // フォントの実メトリクスで描かれる。同梱フォントの descent は
          // 0.288em あるため描画下端はフレーム下端を超え、約物でフレームが
          // 半分に詰まる列末では超過は最大で約 0.67em に達する。フロー高さ
          // いっぱいに組むと、その超過分が #vr-flow の下端で切れてしまう
          // （実測：余裕が約 2.7px しかない）。渡す高さから fontSize * 0.75
          // を差し引き、描画全体が組版領域内に収まるようにする。
          height = Math.max(0, height - Math.ceil(CONFIG.fontSize * maxScale * 0.75));
        }
        var width = view.flow.clientWidth;
        var successes = 0;
        view.blocks.forEach(function (block) {
          var blockFontSize = CONFIG.fontSize * (block.scale || 1);
          var japanese = { family: CONFIG.fontFamily, scale: 1 };
          var latin = { family: CONFIG.fontFamily, scale: CONFIG.latinScale };
          if (block.bold) {
            // エンジンのフォント解決は weight を受け付ける。同梱フォントは
            // Regular のみのため、実表示では合成太字になる場合がある。
            japanese.weight = 'bold';
            latin.weight = 'bold';
          }
          var options = {
            text: block.text,
            direction: vertical ? 'tbRl' : 'lrTb',
            width: vertical ? 'auto' : width,
            height: vertical ? height : 'auto',
            fontSize: blockFontSize,
            lineHeightScale: CONFIG.lineHeightScale,
            letterSpacing: CONFIG.letterSpacing,
            fonts: {
              japanese: japanese,
              latin: latin
            },
            kinsoku: true,
            punctuationMode: 'stone',
            dividesByWords: !!CONFIG.dividesByWords,
            allowsTateChuYoko: true
          };
          if (block.links && block.links.length) {
            // リンク範囲は色を変えて組版する。エンジンの spans は
            // UTF-16 コード単位の範囲で受けるため、書記素位置から
            // 変換する（実エンジンで検証済み）。
            var segs = graphemeSegments(block.text);
            var offsets = [0];
            for (var si = 0; si < segs.length; si++) {
              offsets.push(offsets[si] + segs[si].length);
            }
            options.spans = block.links.map(function (r) {
              return {
                start: offsets[Math.min(r.start, segs.length)],
                end: offsets[Math.min(r.end, segs.length)],
                color: EPUB_LINK_COLOR
              };
            });
          }
          try {
            if (block.handle) {
              block.handle.update(options);
            } else {
              block.handle = mountStoneText(block.stone, Object.assign({}, options, {
                onLayout: function (layout) {
                  block.lastLayout = layout;
                  showStone(block);
                  drawRuby(block);
                  drawEmphasis(block);
                  if (view.pendingScrollReset) resetScrollToStart(view);
                }
              }));
            }
            showStone(block);
            successes++;
          } catch (e) {
            destroyBlock(block);
            block.stone.replaceChildren();
            showFallback(block);
          }
        });
        applyPendingScrollReset(view);
        // 全ブロックの組版に失敗したら、呼び出し側が元の表示へ戻す
        if (view.blocks.length && successes === 0 && view.onTotalFailure && document.contains(view.back)) {
          view.onTotalFailure();
        }
      } catch (e) {
        view.blocks.forEach(showFallback);
      } finally {
        // フェードインは必ず完了させる（途中で例外があっても真っ白にしない）
        view.wrap.style.opacity = '1';
      }
    });
  }

  // グループ群を組み立て直す（グループ間にだけ区切り線を入れる）
  // extrasList（任意）: 平坦化したブロック順に対応する書式情報の配列
  function setBlocks(view, groups, extrasList) {
    view.blocks.forEach(destroyBlock);
    view.blocks = [];
    view.groups = groups;
    // 内容が差し替わったので、描画後にスクロールを先頭へ戻す
    view.pendingScrollReset = true;
    view.wrap.replaceChildren();
    view.wrap.style.opacity = '0';
    view.answerBlock = null;
    var answerGroup = typeof groups.answerGroup === 'number' ? groups.answerGroup : -1;
    var flatIndex = 0;
    groups.forEach(function (paras, groupIndex) {
      if (groupIndex > 0) {
        var divider = document.createElement('div');
        divider.className = 'vr-divider';
        view.wrap.appendChild(divider);
      }
      paras.forEach(function (text) {
        var extra = extrasList ? extrasList[flatIndex] : null;
        flatIndex++;
        var block = buildBlock(text, extra);
        if (groupIndex === answerGroup && !view.answerBlock) view.answerBlock = block.el;
        view.blocks.push(block);
        view.wrap.appendChild(block.el);
      });
    });
    renderView(view);
  }

  // ---- 従来レビュアー（#content、カードごとにページ再読込） ----
  function initClassic(content) {
    var inner = content.querySelector('#qa') || content;
    if (hasBlockingContent(inner)) return null;
    var groups = splitGroups(extractText(inner));
    if (!groups.length) return null;
    var view = createView('vr-env-classic');
    view.onTotalFailure = function () {
      // 組版が全て失敗した場合は元の表示に戻す
      view.blocks.forEach(destroyBlock);
      view.back.remove();
      content.style.display = '';
    };
    content.style.display = 'none';
    content.parentNode.insertBefore(view.back, content.nextSibling);
    if (VERTICAL) {
      // 文書を rtl にし、ページスクロールの起点を右端にする
      document.documentElement.dir = 'rtl';
    }
    setBlocks(view, groups);
    window.addEventListener('resize', function () { renderView(view); });
    renderView(view);
    return view;
  }

  // ---- 新レビュアー（#qa、内容は JS で差し替え） ----
  function signatureOf(el) {
    var html = el.innerHTML;
    var hash = 0;
    for (var i = 0; i < html.length; i++) {
      hash = (hash * 31 + html.charCodeAt(i)) | 0;
    }
    return html.length + ':' + hash;
  }

  function initNew(qa) {
    var view = null;
    var source = null;
    var signature = null;
    // EPUB 表示中、退避したカード表示（#qa の子）を保持する要素
    var epubStash = null;
    // 現在の内容を「通常表示で確定」させたかどうか。対象外カードなどで
    // 組版しないと決めた内容を、監視のたびに移し直して無限ループに
    // ならないための印。
    var settledPlain = false;

    function ensureSource() {
      source = qa.querySelector('#vr-source');
      if (!source) {
        source = document.createElement('div');
        source.id = 'vr-source';
        source.hidden = true;
        qa.appendChild(source);
      }
      return source;
    }

    // 元内容を保持している要素。#vr-source が #qa の中に生きていればそれ、
    // 無ければ #qa 自身。reviewer.js の差し替え（innerHTML 再設定）で
    // 自前要素ごと消えた場合、source は文書から切り離された stale な
    // 参照になるため、保持チェックが必須（v4 の真っ白バグの一因）。
    function contentHolder() {
      if (source && qa.contains(source)) return source;
      return qa;
    }

    // 元内容だけを複製して署名を取る（自前要素は除く）。内容が変わって
    // いなければ、自分の DOM 操作で監視が再発火しても何もしない。
    function probeSignature() {
      var clone = contentHolder().cloneNode(true);
      var own = clone.querySelectorAll('#vr-back, #vr-source');
      for (var i = 0; i < own.length; i++) own[i].remove();
      return signatureOf(clone);
    }

    // #qa 直下にある元の内容ノードを #vr-source へ移す。
    // reviewer.js の差し替え（innerHTML 再設定）で自前要素ごと消えた場合は
    // 作り直してから移す。追記（裏面など）されたノードも順序どおりに移る。
    function collectOriginalNodes() {
      ensureSource();
      var nodes = Array.prototype.slice.call(qa.childNodes);
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n.id === 'vr-back' || n.id === 'vr-source') continue;
        source.appendChild(n);
      }
    }

    function teardown() {
      if (view) {
        view.blocks.forEach(destroyBlock);
        view.back.remove();
        view = null;
      }
      if (source) {
        if (qa.contains(source)) {
          // 元の内容を #qa 直下へ戻してから自前要素を取り除く
          while (source.firstChild) {
            qa.insertBefore(source.firstChild, source);
          }
          source.remove();
        }
        // 切り離された stale な source は中身ごと失われている（backend が
        // 差し替え済み）ので、戻す対象は無い。参照だけを捨てる。
        source = null;
      }
      qa.classList.remove('vr-on');
      document.documentElement.classList.remove('vr-active');
    }

    // 組版が全ブロック失敗した場合の安全弁：元のカード表示に戻す。
    function handleTotalFailure(failedView) {
      if (view !== failedView) return;
      teardown();
      settledPlain = true;
    }

    // ---- EPUB（この画面の中で段落を表示する） ---------------------------
    // 現在の段落を #qa へ供給し直す。backend の差し替えで自前要素ごと
    // 消えた場合の自己回復もここで行う。
    function feedEpubParagraph() {
      teardown();
      while (qa.firstChild) qa.removeChild(qa.firstChild);
      var container = document.createElement('div');
      container.id = 'vr-epub-content';
      var item = epub.paragraphs[epub.index];
      if (item.image) {
        var img = document.createElement('img');
        img.className = 'vr-epub-img';
        img.src = item.image;
        img.alt = '';
        container.appendChild(img);
      } else {
        container.innerHTML = item.html;
      }
      qa.appendChild(container);
      signature = null;
      settledPlain = false;
    }

    // 供給済みの段落が現在の項目と一致しているか（自己回復の判定）。
    // 画像項目は img 要素の src で比べる。
    function epubFeedMatches(container) {
      if (!container) return false;
      var item = epub.paragraphs[epub.index];
      if (item.image) {
        var img = container.querySelector('img.vr-epub-img');
        return !!img && img.getAttribute('src') === item.image;
      }
      return container.innerHTML === item.html;
    }

    // 画像項目の表示：文字組版には混ぜず、画像だけのブロックを組版
    // ビューへ置く（段落ブロックの並びに挟まる形）。
    function setImageBlock(view, src) {
      view.blocks.forEach(destroyBlock);
      view.blocks = [];
      view.groups = [];
      view.answerBlock = null;
      // 内容が差し替わったので、描画後にスクロールを先頭へ戻す
      view.pendingScrollReset = true;
      view.wrap.replaceChildren();
      view.wrap.style.opacity = '0';
      var blockEl = document.createElement('div');
      blockEl.className = 'vr-block vr-image-block';
      var img = document.createElement('img');
      img.className = 'vr-epub-img';
      img.src = src;
      img.alt = '';
      blockEl.appendChild(img);
      view.wrap.appendChild(blockEl);
    }

    function enterEpub() {
      teardown();
      epubShownIndex = -1;
      epubStash = document.createElement('div');
      epubStash.id = 'vr-epub-stash';
      epubStash.hidden = true;
      document.body.appendChild(epubStash);
      while (qa.firstChild) epubStash.appendChild(qa.firstChild);
      feedEpubParagraph();
    }

    function exitEpub() {
      if (epub) epub.active = false;
      epubShownIndex = -1;
      if (epubIndicatorTimer) {
        clearTimeout(epubIndicatorTimer);
        epubIndicatorTimer = null;
      }
      teardown();
      while (qa.firstChild) qa.removeChild(qa.firstChild);
      if (epubStash) {
        while (epubStash.firstChild) qa.appendChild(epubStash.firstChild);
        epubStash.remove();
        epubStash = null;
      }
      signature = null;
      settledPlain = false;
      check();
    }

    function epubGoTo(index) {
      if (!epub || !epub.active) return;
      if (typeof index !== 'number' || isNaN(index)) return;
      if (!epub.paragraphs[index]) {
        // 目標がまだ配置されていない章にある場合は、先に抽出する。
        // 前進時は現在の章の次から順に、ジャンプ時は章を特定して抽出する。
        if (index > epub.index) {
          var current = epub.paragraphs[epub.index];
          var curChapter = current && typeof current.chapter === 'number'
            ? current.chapter : -1;
          var guard = 0;
          while (!epub.paragraphs[index] && curChapter >= 0 &&
            guard++ <= epubBookChapters.length) {
            if (!epubEnsureChapter(curChapter + 1)) break;
            curChapter++;
          }
        }
        if (!epub.paragraphs[index]) {
          var targetChapter = epubChapterForIndex(index);
          if (targetChapter >= 0) epubEnsureChapter(targetChapter);
        }
        if (!epub.paragraphs[index]) {
          // それでも配置できなければ、配置済みの範囲内で最も近い位置へ
          if (index > epub.index) {
            var last = epub.paragraphs.length - 1;
            while (last > epub.index && !epub.paragraphs[last]) last--;
            if (last === epub.index) return;
            index = last;
          } else {
            return;
          }
        }
      }
      var clamped = Math.max(0, Math.min(index, epub.paragraphs.length - 1));
      if (clamped === epub.index && qa.querySelector('#vr-epub-content')) return;
      hideEpubNote();
      epub.index = clamped;
      epubNotify('save/' + epub.index);
      notifyEpubTocActive();
      feedEpubParagraph();
    }

    // ---- EPUB：段落位置の一時表示 ---------------------------------------
    // 下部ナビ（常駐UI）は廃したため、段落が切り替わった時だけ
    // 「n / 総数」を薄く表示して自動で消す。表示先のビューが作り直
    // されることがあるので、表示のたびに要素を用意し直す。
    var epubShownIndex = -1;
    var epubIndicatorTimer = null;
    function showEpubIndicator() {
      if (!view || !epub) return;
      var ind = view.back.querySelector('.vr-epub-indicator');
      if (!ind) {
        ind = document.createElement('div');
        ind.className = 'vr-epub-indicator';
        view.back.appendChild(ind);
      }
      ind.textContent = epubIndicatorText();
      ind.classList.add('vr-show');
      if (epubIndicatorTimer) clearTimeout(epubIndicatorTimer);
      epubIndicatorTimer = setTimeout(function () {
        ind.classList.remove('vr-show');
      }, 1100);
    }

    // 位置チップの文面。今いる章の名前が分かれば併記する。
    // 総数は、全章の抽出が済んでいれば正確な値、まだなら現時点で
    // 配置済みの範囲（裏の抽出が進むにつれて増えていく）。
    function epubIndicatorText() {
      var item = epub.paragraphs[epub.index];
      var chapterTitle = null;
      if (item && epub.chapterTitles && item.chapter != null && item.chapter >= 0) {
        chapterTitle = epub.chapterTitles[item.chapter];
      }
      var total = epubKnownTotal();
      var denom = total >= 0 ? total : epub.paragraphs.length;
      var pos = (epub.index + 1) + ' / ' + denom;
      return chapterTitle ? chapterTitle + '　' + pos : pos;
    }

    // ---- EPUB：脚注ポップアップ -----------------------------------------
    // 注の内容は、位置チップと同じ考え方で一時表示する（常駐UIなし）。
    // タップで閉じ、段落移動でも閉じる。自動でも消える。
    var epubNoteTimer = null;
    function showEpubNote(text) {
      if (!view || !text) return;
      var note = view.back.querySelector('.vr-epub-note');
      if (!note) {
        note = document.createElement('div');
        note.className = 'vr-epub-note';
        view.back.appendChild(note);
      }
      note.textContent = text;
      note.classList.add('vr-show');
      if (epubNoteTimer) clearTimeout(epubNoteTimer);
      epubNoteTimer = setTimeout(hideEpubNote, 8000);
    }

    function hideEpubNote() {
      if (epubNoteTimer) {
        clearTimeout(epubNoteTimer);
        epubNoteTimer = null;
      }
      if (!view) return;
      var note = view.back.querySelector('.vr-epub-note');
      if (note) note.classList.remove('vr-show');
    }

    // ---- EPUB：本文タップ（脚注・リンク） -------------------------------
    // 組版結果は SVG のため、タップ位置をエンジンのグリフ座標へ
    // 逆引きしてリンク範囲に当たったかを判定する（ルビと同じ座標系）。
    function handleEpubTap(t) {
      if (!view) return;
      var note = view.back.querySelector('.vr-epub-note');
      if (note && note.classList.contains('vr-show')) {
        hideEpubNote();
        return;
      }
      for (var bi = 0; bi < view.blocks.length; bi++) {
        var block = view.blocks[bi];
        if (!block.links || !block.links.length || !block.lastLayout) continue;
        var rect = block.stone.getBoundingClientRect();
        var lx = t.clientX - rect.left;
        var ly = t.clientY - rect.top;
        var glyphs = [];
        block.lastLayout.runs.forEach(function (run) {
          if (!run.isNewline) glyphs.push(run);
        });
        for (var gi = 0; gi < glyphs.length; gi++) {
          var f = glyphs[gi].frame;
          if (lx >= f.x && lx < f.x + f.width && ly >= f.y && ly < f.y + f.height) {
            for (var li = 0; li < block.links.length; li++) {
              var range = block.links[li];
              if (gi >= range.start && gi < range.end) {
                activateEpubLink(range.link);
                return;
              }
            }
            return; // グリフは特定できたがリンク範囲外
          }
        }
      }
    }

    function activateEpubLink(link) {
      if (!link || !epub) return;
      var key = link.chapter + '#' + link.fragment;
      var info = link.fragment ? epubIdInfo[key] : null;
      if (!info && link.fragment && link.chapter != null &&
        !(epubChapterData[link.chapter] && epubChapterData[link.chapter].placed)) {
        // リンク先の章が未配置なら先に抽出する（脚注・ジャンプ共通）
        if (epubEnsureChapter(link.chapter)) {
          info = epubIdInfo[key] || null;
        }
      }
      var isNote = link.noteref ||
        (info && (info.tag === 'ASIDE' || /note|footnote/i.test(link.fragment || '')));
      if (isNote && info && info.text) {
        showEpubNote(info.text);
        return;
      }
      var target = link.fragment ? epubIdIndex[key] : null;
      if (typeof target === 'number') {
        epubGoTo(target);
        return;
      }
      var current = epub.paragraphs[epub.index];
      var currentChapter = current ? current.chapter : null;
      if (link.chapter != null && link.chapter !== currentChapter &&
        typeof epubChapterStarts[link.chapter] === 'number') {
        epubGoTo(epubChapterStarts[link.chapter]);
        return;
      }
      // ジャンプ先が特定できない脚注的なリンクは、内容があれば表示する
      if (info && info.text) showEpubNote(info.text);
    }

    // ---- EPUB：スワイプによる段落移動 -----------------------------------
    // 判定の考え方はカード側の A3（__vrScrollDirection）と同じで、
    // 「その方向へもうスクロールできない位置」から始まったスワイプ
    // だけを段落移動に使う。スクロール途中のスワイプは従来どおり
    // スクロールになる（タッチ開始時点のスクロール位置で判定する）。
    // - 縦書き: 読み進める方向は pos（=-scrollLeft）が増える方向で、
    //   指を右へ動かす操作に対応する。末尾（pos = max）で右スワイプ
    //   → 次の段落／先頭（pos = 0）で左スワイプ → 前の段落。
    //   （A3 が末尾で右スワイプをジェスチャーとして通すのと同じ向き）
    // - 横書き: 末尾（下端）で上スワイプ → 次の段落／先頭（上端）で
    //   下スワイプ → 前の段落。
    // - 段落が1画面に収まりスクロール不要な場合は両端にいることに
    //   なるので、スワイプの方向だけで移動が決まる。
    // EPUB 中はネイティブ側のジェスチャーがゲートされているため、
    // 段落移動はこのタッチ監視（JS 側）で完結させる。
    var EPUB_SWIPE_MIN = 48; // px
    var epubTouch = null;

    function epubScrollSnapshot() {
      if (!view) return null;
      var flow = view.flow;
      if (isVertical()) {
        return { pos: -flow.scrollLeft, max: flow.scrollWidth - flow.clientWidth };
      }
      return { pos: flow.scrollTop, max: flow.scrollHeight - flow.clientHeight };
    }

    function onEpubTouchStart(e) {
      epubTouch = null;
      if (!epub || !epub.active || !view) return;
      if (!e.touches || e.touches.length !== 1) return;
      var t = e.touches[0];
      if (!t.target || !view.flow.contains(t.target)) return;
      var snap = epubScrollSnapshot();
      if (!snap) return;
      epubTouch = {
        x: t.pageX, y: t.pageY, clientX: t.clientX, clientY: t.clientY,
        time: Date.now(), pos: snap.pos, max: snap.max
      };
    }

    function onEpubTouchEnd(e) {
      var start = epubTouch;
      epubTouch = null;
      if (!start || !epub || !epub.active) return;
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      var dx = t.pageX - start.x;
      var dy = t.pageY - start.y;
      // ほぼ動いていない短いタッチはタップとして扱い、脚注リンク等を
      // 判定する（スワイプ判定より先に行う）
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && Date.now() - start.time < 500) {
        handleEpubTap(t);
        return;
      }
      var eps = 1;
      if (isVertical()) {
        if (Math.abs(dx) < EPUB_SWIPE_MIN || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        if (dx > 0 && start.pos >= start.max - eps) {
          epubGoTo(epub.index + 1);
        } else if (dx < 0 && start.pos <= eps) {
          epubGoTo(epub.index - 1);
        }
      } else {
        if (Math.abs(dy) < EPUB_SWIPE_MIN || Math.abs(dy) < Math.abs(dx) * 1.5) return;
        if (dy < 0 && start.pos >= start.max - eps) {
          epubGoTo(epub.index + 1);
        } else if (dy > 0 && start.pos <= eps) {
          epubGoTo(epub.index - 1);
        }
      }
    }

    qa.addEventListener('touchstart', onEpubTouchStart, { passive: true });
    qa.addEventListener('touchend', onEpubTouchEnd, { passive: true });
    qa.addEventListener('touchcancel', function () { epubTouch = null; }, { passive: true });

    function check() {
      try {
        checkInner();
      } catch (e) {
        // 組版処理の例外では、元の表示に戻して真っ白を防ぐ
        try { teardown(); } catch (ignored) {}
        settledPlain = true;
      }
    }

    function checkInner() {
      if (!ENABLED || engineFailed) {
        teardown();
        signature = null;
        settledPlain = false;
        return;
      }
      // backend が #qa へ追記したノードがあれば、先に source へ取り込む
      if (source && qa.contains(source)) collectOriginalNodes();
      if (epub && epub.active) {
        // EPUB 表示中：供給した段落が backend の差し替え等で失われて
        // いたら、現在の段落を供給し直す（自己回復）
        var epubHolder = contentHolder();
        var fed = epubHolder.querySelector
          ? epubHolder.querySelector('#vr-epub-content')
          : null;
        if (!epubFeedMatches(fed)) {
          feedEpubParagraph();
          return;
        }
      }
      var sig = probeSignature();
      // 内容の差し替え（innerHTML の再設定）で自前コンテナごと消えている
      // ことがある。その場合は破棄して作り直す（v3 にあったガード。
      // v4 で脱落し、切り離されたビューへ組版し続けて真っ白になった）。
      var viewDetached = !!view && !qa.contains(view.back);
      if (sig === signature && !viewDetached && (view || settledPlain)) return;
      var holder = contentHolder();
      var epubContainer = (epub && epub.active)
        ? holder.querySelector('#vr-epub-content')
        : null;
      var epubItem = epubContainer ? epub.paragraphs[epub.index] : null;
      if (epubItem && epubItem.image) {
        // 画像項目：組版はせず、画像ブロックだけを表示する
        collectOriginalNodes();
        if (viewDetached) {
          view.blocks.forEach(destroyBlock);
          view = null;
        }
        if (!view) {
          view = createView('vr-env-new');
          view.onTotalFailure = (function (created) {
            return function () { handleTotalFailure(created); };
          })(view);
          qa.appendChild(view.back);
        } else {
          syncViewMode(view);
        }
        qa.classList.add('vr-on');
        document.documentElement.classList.add('vr-active');
        signature = sig;
        settledPlain = false;
        setImageBlock(view, epubItem.image);
        if (epub.index !== epubShownIndex) {
          epubShownIndex = epub.index;
          showEpubIndicator();
        }
        renderView(view);
        return;
      }
      var groups;
      var blockExtras = null;
      if (epubContainer) {
        // EPUB 段落はルビ・書式情報を保持したまま取り出す
        var extracted = extractEpubGroups(epubContainer);
        groups = extracted.groups;
        blockExtras = extracted.extras;
        // 章の最初の画面には章タイトルを先頭に含める（本文側が同じ
        // 見出しを既に持っている場合は二重にしない）
        var epubItemNow = epub.paragraphs[epub.index];
        if (epubItemNow && epubItemNow.chapterStart && epubItemNow.chapterTitle &&
          groups.length && groups[0]) {
          var firstText = groups[0].length ? groups[0][0] : '';
          var titleText = epubItemNow.chapterTitle;
          if (firstText !== titleText && firstText.indexOf(titleText) !== 0) {
            groups[0].unshift(titleText);
            blockExtras.unshift({
              scale: 1.4, bold: true, rubies: null, emphases: null, links: null
            });
          }
        }
      } else {
        groups = splitGroups(extractText(holder));
      }
      if ((!epubContainer && hasBlockingContent(holder)) || !groups.length) {
        // 対象外カード・空テキストは通常表示のままにする
        teardown();
        signature = sig;
        settledPlain = true;
        return;
      }
      collectOriginalNodes();
      if (viewDetached) {
        view.blocks.forEach(destroyBlock);
        view = null;
      }
      if (!view) {
        view = createView('vr-env-new');
        view.onTotalFailure = (function (created) {
          return function () { handleTotalFailure(created); };
        })(view);
        qa.appendChild(view.back);
      } else {
        syncViewMode(view);
      }
      qa.classList.add('vr-on');
      document.documentElement.classList.add('vr-active');
      signature = sig;
      settledPlain = false;
      setBlocks(view, groups, blockExtras);
      if (epub && epub.active && epub.index !== epubShownIndex) {
        // 段落が切り替わった時だけ、位置を一時表示する（常駐UIなし）
        epubShownIndex = epub.index;
        showEpubIndicator();
      }
      renderView(view);
    }

    window.addEventListener('resize', function () {
      if (view) renderView(view);
    });

    var observer = new MutationObserver(function () {
      check();
    });
    observer.observe(qa, { childList: true });
    check();

    return {
      reapply: function () {
        // 設定変更時：現在の内容を新しい設定で組み直す
        signature = null;
        settledPlain = false;
        if (view) syncViewMode(view);
        check();
        if (view) renderView(view);
      },
      enterEpub: enterEpub,
      exitEpub: exitEpub,
      // 目次からのジャンプ（Kotlin 側の目次ダイアログから呼ばれる）。
      // フラグメントがあればその要素を含む段落へ、なければ章の先頭へ。
      // 未抽出の章はその場で抽出してから移動する（遅延抽出）。
      goToChapter: function (chapter, fragment) {
        if (!epub || !epub.active) return;
        epubEnsureChapter(chapter);
        var key = chapter + '#' + (fragment || '');
        if (fragment && typeof epubIdIndex[key] === 'number') {
          epubGoTo(epubIdIndex[key]);
          return;
        }
        if (typeof epubChapterStarts[chapter] === 'number') {
          epubGoTo(epubChapterStarts[chapter]);
        }
      }
    };
  }

  var engineReady = loadEngine();
  var newEnv = null;

  // 学習中の設定変更フック（Kotlin 側のメニューから呼ばれる）。
  // 部分設定を受け取り、CSS変数と組版へ即時反映する。
  window.__vrApplyConfig = function (partial) {
    if (!partial) return;
    Object.assign(CONFIG, partial);
    VERTICAL = CONFIG.mode === 'vertical';
    ENABLED = CONFIG.mode === 'vertical' || CONFIG.mode === 'horizontal';
    applyCssVars();
    if (newEnv) newEnv.reapply();
  };

  // スクロール可否の方向対応フック（ankidroid-reviewer.js から呼ばれる）。
  // #vr-flow 内のタッチについてのみ判定し、それ以外は undefined を返して
  // 従来の判定へ委ねる。ジェスチャーの方向へこれ以上スクロールできない
  // 位置では、その方向のスクロール可能方向を返さない（＝スワイプが
  // レビュアーのジェスチャーとして通る）。縦書きの末尾は左端
  // （scrollLeft = -(scrollWidth - clientWidth)）。横書きの縦スクロール
  // 末尾でも同じ規則を適用する（仕組みが対称で、判定は「その方向へ
  // スクロールできるか」だけを見るため、既存のジェスチャー仕様と
  // 矛盾しない）。
  window.__vrScrollDirection = function (target, deltaX, deltaY) {
    var flow = document.getElementById('vr-flow');
    if (!flow || !target || (target !== flow && !flow.contains(target))) {
      return undefined;
    }
    var eps = 1;
    if (isVertical()) {
      var max = flow.scrollWidth - flow.clientWidth;
      if (deltaX === 0) return max > 0 ? 'h' : null;
      // direction: rtl のため scrollLeft は 0 が開始位置、
      // -(scrollWidth - clientWidth) が末尾。pos は読み進んだ量。
      var pos = -flow.scrollLeft;
      var canH = (deltaX > 0 && pos < max - eps) || (deltaX < 0 && pos > eps);
      return canH ? 'h' : null;
    }
    var maxV = flow.scrollHeight - flow.clientHeight;
    if (deltaY === 0) return maxV > 0 ? 'v' : null;
    var canV = (deltaY > 0 && flow.scrollTop > eps) ||
      (deltaY < 0 && flow.scrollTop < maxV - eps);
    return canV ? 'v' : null;
  };

  // ---- EPUB の入口（Kotlin 側から呼ばれる） ------------------------------
  // Kotlin 側は「CSS → 目次 → 画像パス一覧 → 章（まとめて）→ 開始」の
  // 順に渡す。供給の開始（前回の開始／停止で閉じた状態からの最初の
  // 呼び出し）で、前書籍の保留分（章・画像）を破棄する。CSS は本ごとに
  // 最低1回呼ばれる前提で、最初の呼び出しで前書籍のルールを破棄する。
  function epubBeginSupply() {
    if (epubSupplyOpen) return;
    epubSupplyOpen = true;
    epubPendingChapters = [];
    epubImages = {};
    epubImagePaths = {};
  }

  window.__vrEpubAddCss = function (cssText) {
    epubBeginSupply();
    if (!epubCssReceiving) {
      epubCssRules = [];
      epubCssReceiving = true;
    }
    if (typeof cssText === 'string' && cssText) {
      epubCssRules = epubCssRules.concat(parseCssRules(cssText));
    }
  };

  window.__vrEpubAddToc = function (json) {
    epubBeginSupply();
    try {
      var parsed = JSON.parse(json);
      epubPendingToc = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      epubPendingToc = [];
    }
  };

  window.__vrEpubAddChapter = function (html, base) {
    if (typeof html !== 'string' || !html) return;
    epubBeginSupply();
    epubPendingChapters.push({ html: html, base: base || '' });
  };

  // 章のまとめ渡し（v13）：[{ html, base }] の JSON 配列を一度に受け取る。
  // evaluateJavascript の往復回数と、巨大な文字列リテラルの受け渡しを
  // 減らすため、Kotlin 側は章を適度な大きさのバッチに分けて渡す。
  window.__vrEpubAddChapters = function (json) {
    epubBeginSupply();
    var list;
    try {
      list = JSON.parse(json);
    } catch (e) {
      return;
    }
    if (!Array.isArray(list)) return;
    list.forEach(function (ch) {
      if (ch && typeof ch.html === 'string' && ch.html) {
        epubPendingChapters.push({ html: ch.html, base: ch.base || '' });
      }
    });
  };

  // 画像はパス一覧だけを受け取る（v13）。バイト列は表示時に
  // epubimg: スキームで Kotlin 側から引くため、先行して送らない。
  window.__vrEpubSetImages = function (json) {
    epubBeginSupply();
    var list;
    try {
      list = JSON.parse(json);
    } catch (e) {
      return;
    }
    if (!Array.isArray(list)) return;
    epubImagePaths = {};
    list.forEach(function (path) {
      if (typeof path === 'string' && path) epubImagePaths[path] = true;
    });
  };

  // 互換用：data URI を直接渡す場合（その画像だけ即時解決できる）。
  window.__vrEpubAddImage = function (path, dataUri) {
    if (typeof path === 'string' && path && typeof dataUri === 'string' && dataUri) {
      epubImages[path] = dataUri;
    }
  };

  // 本の向き指定を、章の html/body の inline style と CSS の
  // writing-mode から推定する（spine の page-progression-direction が
  // Kotlin から渡された場合はそちらが優先される）。推定に失敗しても
  // 本は開けるようにする（例外は握りつぶして null を返す）。
  function detectBookDirection() {
    try {
      return detectBookDirectionImpl();
    } catch (e) {
      return null;
    }
  }

  function detectBookDirectionImpl() {
    for (var i = 0; i < epubPendingChapters.length && i < 3; i++) {
      var doc = new DOMParser().parseFromString(epubPendingChapters[i].html, 'text/html');
      if (!doc || !doc.documentElement) continue;
      var chapterCss = '';
      doc.querySelectorAll('style').forEach(function (s) {
        chapterCss += (s.textContent || '') + '\n';
      });
      var rules = epubCssRules.concat(parseCssRules(chapterCss));
      var els = [doc.documentElement, doc.body];
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        if (!el) continue;
        var wm = (el.style && el.style.getPropertyValue('writing-mode')) ||
          cssCascade(el, 'writingMode', rules);
        if (wm) {
          if (/vertical/.test(wm)) return 'vertical';
          if (/horizontal/.test(wm)) return 'horizontal';
        }
      }
    }
    return null;
  }

  window.__vrEpubStart = function (payload) {
    // 開始処理全体を例外から隔離する：失敗したら無言で固まらず、
    // error 通知で理由を Kotlin 側（ユーザー表示）へ伝える。
    try {
      epubStartImpl(payload);
    } catch (e) {
      epubNotify('error/unsupported');
    }
  };

  // ---- EPUB：遅延抽出（v13） -------------------------------------------
  // 章を抽出して結果を保持する（抽出済みならそれを返す）。
  // 章タイトルは目次ラベル優先、無ければ最初の見出し（従来と同じ）。
  function epubExtractChapter(ci) {
    var data = epubChapterData[ci];
    if (data) return data;
    var result;
    try {
      result = extractParagraphsFromChapter(
        epubBookChapters[ci], ci, epubChapterIndexByPath);
    } catch (e) {
      // 1章の抽出例外で本全体を落とさない（その章だけ読み飛ばす）
      result = { items: [], firstHeading: null, idInfo: {}, idIndex: {} };
    }
    var tocTitle = null;
    for (var ti = 0; ti < epubBookToc.length; ti++) {
      if (epubBookToc[ti] && epubBookToc[ti].chapter === ci && epubBookToc[ti].title) {
        tocTitle = epubBookToc[ti].title;
        break;
      }
    }
    var title = tocTitle || result.firstHeading || null;
    result.items.forEach(function (item, ii) {
      item.chapter = ci;
      if (ii === 0) {
        item.chapterStart = true;
        item.chapterTitle = title;
      }
    });
    data = {
      items: result.items, idInfo: result.idInfo, idIndex: result.idIndex,
      title: title, placed: false
    };
    epubChapterData[ci] = data;
    epubChapterCounts[ci] = result.items.length;
    return data;
  }

  // ci より前の章の段落数がすべて判明しているか（配置の前提）。
  function epubChapterStartKnown(ci) {
    for (var i = 0; i < ci; i++) {
      if (typeof epubChapterCounts[i] !== 'number') return false;
    }
    return true;
  }

  function epubChapterStartOf(ci) {
    var start = epubCoverOffset;
    for (var i = 0; i < ci; i++) start += epubChapterCounts[i] || 0;
    return start;
  }

  // 抽出済みの章を、本全体の段落配列の正しい位置へ配置する。
  function epubPlaceChapter(ci) {
    var data = epubChapterData[ci];
    if (!data || data.placed || !epub) return false;
    if (!epubChapterStartKnown(ci)) return false;
    var start = epubChapterStartOf(ci);
    epubChapterStarts[ci] = start;
    epub.chapterTitles[ci] = data.title;
    for (var j = 0; j < data.items.length; j++) {
      epub.paragraphs[start + j] = data.items[j];
    }
    Object.keys(data.idInfo).forEach(function (k) { epubIdInfo[k] = data.idInfo[k]; });
    Object.keys(data.idIndex).forEach(function (k) {
      epubIdIndex[k] = data.idIndex[k] + start;
    });
    data.placed = true;
    return true;
  }

  // ジャンプ等で必要になった章を、その場で抽出して配置する。
  // 配置には前の章の段落数が必要なので、未判明なら前の章も抽出する
  // （抽出はするが配置は対象章だけ。残りは裏の抽出が順に配置する）。
  function epubEnsureChapter(ci) {
    if (!epub || ci < 0 || ci >= epubBookChapters.length) return false;
    epubExtractChapter(ci);
    for (var i = 0; i < ci; i++) {
      if (typeof epubChapterCounts[i] !== 'number') epubExtractChapter(i);
    }
    epubPlaceChapter(ci);
    var data = epubChapterData[ci];
    return !!(data && data.placed);
  }

  // 本全体の段落インデックスから章を引く（全章の段落数が判明して
  // いるときだけ解決できる。できなければ -1）。
  function epubChapterForIndex(index) {
    var acc = epubCoverOffset;
    for (var ci = 0; ci < epubBookChapters.length; ci++) {
      var n = epubChapterCounts[ci];
      if (typeof n !== 'number') return -1;
      if (index < acc + n) return ci;
      acc += n;
    }
    return -1;
  }

  function epubAllCountsKnown() {
    if (!epubBookChapters.length) return false;
    for (var ci = 0; ci < epubBookChapters.length; ci++) {
      if (typeof epubChapterCounts[ci] !== 'number') return false;
    }
    return true;
  }

  // 段落総数（表紙込み）。全章の段落数が判明していなければ -1。
  function epubKnownTotal() {
    if (!epubAllCountsKnown()) return -1;
    var total = epubCoverOffset;
    epubChapterCounts.forEach(function (n) { total += n || 0; });
    return total;
  }

  // 章ごとの段落数を Kotlin 側へ知らせる（次回開くときの開始章の
  // 特定と、総数の即時確定に使うキャッシュ。-1 は未判明）。
  function notifyEpubCounts() {
    epubNotify('counts/' + JSON.stringify(epubChapterCounts.map(function (n) {
      return typeof n === 'number' ? n : -1;
    })));
  }

  // ---- EPUB：裏での逐次抽出 -------------------------------------------
  // 開始画面を出したあと、残りの章を少しずつ抽出・配置する。
  // 1回の実行は短時間で区切り、スクロールやスワイプを妨げない。
  function epubNextUnplaced() {
    for (var ci = 0; ci < epubBookChapters.length; ci++) {
      var data = epubChapterData[ci];
      if (!data || !data.placed) return ci;
    }
    return -1;
  }

  function scheduleEpubBackground() {
    if (epubBackgroundTimer != null) return;
    if (!epub || !epub.active) return;
    if (epubNextUnplaced() < 0) return;
    epubBackgroundTimer = setTimeout(runEpubBackground, 30);
  }

  function stopEpubBackground() {
    if (epubBackgroundTimer != null) {
      clearTimeout(epubBackgroundTimer);
      epubBackgroundTimer = null;
    }
  }

  function runEpubBackground() {
    epubBackgroundTimer = null;
    if (!epub || !epub.active) return;
    var deadline = Date.now() + 24;
    var progressed = false;
    while (true) {
      var ci = epubNextUnplaced();
      if (ci < 0) break;
      if (!epubChapterData[ci]) epubExtractChapter(ci);
      epubPlaceChapter(ci);
      progressed = true;
      if (Date.now() >= deadline) break;
    }
    if (progressed) {
      // 章ごとの段落数キャッシュは、頻繁に送ると通知が煩くなるため
      // 間引く（完了時は必ず送る）。
      if (Date.now() - epubLastCountsNotifyAt >= 1000) {
        epubLastCountsNotifyAt = Date.now();
        notifyEpubCounts();
      }
      notifyEpubTocActive();
    }
    if (epubNextUnplaced() < 0) {
      // 全章の配置が終わった：総数を確定させる
      var total = epubKnownTotal();
      if (total >= 0) epubNotify('total/' + total);
      epubLastCountsNotifyAt = Date.now();
      notifyEpubCounts();
    } else {
      scheduleEpubBackground();
    }
  }

  function epubStartImpl(payload) {
    if (!payload) return;
    if (document.getElementById('content')) {
      // 従来レビュアーでは開かない（入口は新レビュアーのみ）
      epubNotify('error/unsupported');
      return;
    }
    stopEpubBackground();
    var toc = epubPendingToc || [];
    epubPendingToc = null;
    epubDirection = payload.direction || detectBookDirection();
    // その本についてユーザーが以前に選んだ向き（あれば本の指定より優先）
    epubUserDirection = payload.userDirection || null;
    epubBookChapters = epubPendingChapters;
    epubPendingChapters = [];
    epubSupplyOpen = false;
    epubCssReceiving = false;
    epubChapterIndexByPath = {};
    epubBookChapters.forEach(function (ch, i) {
      if (ch.base) epubChapterIndexByPath[ch.base] = i;
    });
    epubBookToc = toc;
    epubChapterData = [];
    epubChapterCounts = [];
    var cachedCounts = Array.isArray(payload.chapterCounts) ? payload.chapterCounts : null;
    for (var ci = 0; ci < epubBookChapters.length; ci++) {
      var cached = cachedCounts ? cachedCounts[ci] : null;
      epubChapterCounts.push(typeof cached === 'number' && cached >= 0 ? cached : null);
    }
    epubIdInfo = {};
    epubIdIndex = {};
    epubChapterStarts = [];
    epubCoverOffset = 0;
    epubLastCountsNotifyAt = 0;
    epubLastTocActive = null;

    epub = {
      title: payload.title || '',
      paragraphs: [],
      chapterTitles: [],
      toc: toc,
      index: 0,
      active: true
    };

    // 表紙：本の先頭が同じ画像でなければ、先頭の画面として差し込む。
    // 重複判定には第0章の最初の項目が要るため、第0章は開始時に抽出する。
    var coverUrl = null;
    if (typeof payload.coverPath === 'string' && payload.coverPath) {
      coverUrl = epubImageUrl(payload.coverPath);
    } else if (typeof payload.cover === 'string' && payload.cover) {
      coverUrl = payload.cover; // 互換（data URI 等が直接渡された場合）
    }
    if (coverUrl && epubBookChapters.length) {
      var firstData = epubExtractChapter(0);
      var firstItem = firstData.items[0];
      if (!(firstItem && firstItem.image === coverUrl)) {
        epubCoverOffset = 1;
        epub.paragraphs[0] = { image: coverUrl, chapter: -1, cover: true };
      }
    }

    // 開始位置を含む章を特定する。段落数が未判明の章は抽出して数える
    // （開始章とそれより前の章は、開始時にまとめて抽出・配置される）。
    // キャッシュは段落数だけなので、開始章の項目自体は必ず抽出する。
    var startIndex = typeof payload.startIndex === 'number' ? payload.startIndex : 0;
    var startChapter = -1;
    var acc = epubCoverOffset;
    for (var cj = 0; cj < epubBookChapters.length; cj++) {
      if (typeof epubChapterCounts[cj] !== 'number') epubExtractChapter(cj);
      if (startIndex < acc + epubChapterCounts[cj]) {
        startChapter = cj;
        epubExtractChapter(cj);
        break;
      }
      acc += epubChapterCounts[cj];
    }
    if (startChapter < 0) {
      startChapter = epubBookChapters.length - 1;
      if (startChapter >= 0) epubExtractChapter(startChapter);
    }
    for (var cp = 0; cp <= startChapter && cp < epubBookChapters.length; cp++) {
      epubPlaceChapter(cp);
    }

    // 開始位置に表示できる項目が無い（開始章が空・保存位置が古い等）
    // 場合は、後続の章も抽出して表示できる位置へ寄せる。
    var lastPlaced = epub.paragraphs.length - 1;
    while (lastPlaced >= 0 && !epub.paragraphs[lastPlaced]) lastPlaced--;
    if (lastPlaced < 0 || !epub.paragraphs[Math.min(startIndex, lastPlaced)]) {
      var cn = startChapter + 1;
      while (lastPlaced < 0 && cn < epubBookChapters.length) {
        epubExtractChapter(cn);
        epubPlaceChapter(cn);
        cn++;
        lastPlaced = epub.paragraphs.length - 1;
        while (lastPlaced >= 0 && !epub.paragraphs[lastPlaced]) lastPlaced--;
      }
    }
    if (lastPlaced < 0) {
      epub = null;
      epubNotify('error/empty');
      return;
    }
    var index = Math.max(0, Math.min(startIndex, lastPlaced));
    while (index > 0 && !epub.paragraphs[index]) index--;
    epub.index = index;
    if (newEnv) {
      newEnv.enterEpub();
      epubNotify('save/' + epub.index);
      // 最初の画面が出たことを知らせる（読み込み中表示を外す合図）
      epubNotify('ready');
    } else {
      // エンジン読み込み完了後に開始する
      epubPendingStart = true;
    }
    // 段落数がすべて判明していれば（キャッシュのある本）総数を即時に確定
    var knownTotal = epubKnownTotal();
    if (knownTotal >= 0) {
      epubNotify('total/' + knownTotal);
      notifyEpubCounts();
    }
    notifyEpubTocActive();
    scheduleEpubBackground();
  }

  window.__vrEpubGoToChapter = function (chapter, fragment) {
    if (newEnv) newEnv.goToChapter(chapter, fragment || '');
  };

  // 読書中の向き切り替え（Kotlin 側の組版設定ダイアログから呼ばれる）。
  // その本のユーザー選択として保持し、本の指定より優先する。
  // 保存（本ごとの設定として次回も効かせる）は Kotlin 側が行う。
  window.__vrEpubSetDirection = function (dir) {
    if (dir !== 'vertical' && dir !== 'horizontal') return;
    epubUserDirection = dir;
    if (newEnv) newEnv.reapply();
  };

  window.__vrEpubStop = function () {
    stopEpubBackground();
    if (newEnv) newEnv.exitEpub();
    epub = null;
    epubPendingStart = null;
    epubSupplyOpen = false;
    epubImages = {};
    epubImagePaths = {};
    epubBookChapters = [];
    epubChapterData = [];
    epubChapterCounts = [];
    epubCoverOffset = 0;
    epubDirection = null;
    epubUserDirection = null;
    epubIdInfo = {};
    epubIdIndex = {};
    epubChapterStarts = [];
    epubLastTocActive = null;
    epubNotify('close');
  };

  var content = document.getElementById('content');
  var qa = document.getElementById('qa');
  if (content) {
    if (ENABLED) {
      engineReady.then(function () { initClassic(content); });
    }
  } else if (qa) {
    engineReady.then(function () {
      newEnv = initNew(qa);
      if (epubPendingStart && epub && epub.active) {
        epubPendingStart = null;
        newEnv.enterEpub();
        epubNotify('save/' + epub.index);
        epubNotify('ready');
      }
    });
  }
})();
