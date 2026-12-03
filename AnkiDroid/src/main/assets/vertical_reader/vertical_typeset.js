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
  var epub = null; // { title, paragraphs: [{html} | {image}], index, active }
  var epubPendingChapters = []; // [{ html, base }] base は章ファイルの EPUB 内パス
  var epubPendingStart = null;
  // EPUB 内の画像（解決済みパス -> data URI）。Kotlin 側が章に続けて渡す。
  var epubImages = {};

  function epubNotify(detail) {
    try {
      document.dispatchEvent(new CustomEvent('vrepub-nav', { detail: detail }));
    } catch (e) { /* 通知はベストエフォート */ }
    try {
      window.location.href = 'vrepub:' + detail;
    } catch (e) { /* WebView 側で横取りされる */ }
  }

  // ---- EPUB：章（XHTML）から段落を取り出す -------------------------------
  var EPUB_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure';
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

  // 参照を data URI へ解決する。解決できなければ null（その画像だけ落とす）。
  function lookupEpubImage(baseDir, src) {
    if (!src) return null;
    return epubImages[resolveEpubPath(baseDir, src)] || null;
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
  function splitBlockSegments(el, baseDir) {
    var items = [];
    var buf = '';
    function flushText() {
      var clean = buf;
      buf = '';
      if (chapterTextOnly(clean)) items.push({ html: clean });
    }
    function emitImage(src) {
      var dataUri = lookupEpubImage(baseDir, src);
      if (!dataUri) return;
      flushText();
      items.push({ image: dataUri });
    }
    function containsImage(node) {
      return !!(node.querySelector &&
        (node.querySelector('img') || node.querySelector('image')));
    }
    function walk(node) {
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child.nodeType === 3) {
          buf += escapeChapterText(child.textContent);
        } else if (child.nodeType === 1) {
          var tag = (child.tagName || '').toUpperCase();
          if (tag === 'BR') {
            buf += '<br>';
          } else if (tag === 'IMG') {
            emitImage(epubImgSrc(child));
          } else if (tag === 'SVG') {
            emitImage(epubSvgSrc(child));
          } else if (tag === 'IMAGE') {
            emitImage(child.getAttribute('href') || child.getAttribute('xlink:href'));
          } else if (tag === 'RUBY' || tag === 'RT' || tag === 'RP') {
            buf += '<' + tag.toLowerCase() + '>' + sanitizeChapterNode(child) +
              '</' + tag.toLowerCase() + '>';
          } else if (EPUB_SKIP_TAGS[tag]) {
            // 表・スクリプトなどは対象外
          } else if (containsImage(child)) {
            walk(child);
          } else {
            buf += sanitizeChapterNode(child);
          }
        }
      }
    }
    walk(el);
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

  function extractParagraphsFromChapter(chapter) {
    var html = typeof chapter === 'string' ? chapter : chapter.html;
    var baseDir = epubChapterDir(typeof chapter === 'string' ? '' : chapter.base);
    var doc = new DOMParser().parseFromString(html, 'text/html');
    if (!doc || !doc.body) return [];
    var candidates = [];
    doc.body.querySelectorAll(EPUB_BLOCK_SELECTOR + ', div').forEach(function (el) {
      if (isEpubCandidate(el)) candidates.push(el);
    });
    var candidateSet = new Set(candidates);
    var consumed = new Set();
    function markConsumed(el) {
      consumed.add(el);
      el.querySelectorAll('*').forEach(function (d) { consumed.add(d); });
    }
    var items = [];
    // 文書順に走査する。候補ブロックはセグメント化し、候補の外にある
    // 画像（ブロック要素に包まれていないもの）はその位置で拾う。
    doc.body.querySelectorAll('*').forEach(function (el) {
      if (consumed.has(el)) return;
      var tag = (el.tagName || '').toUpperCase();
      if (candidateSet.has(el)) {
        splitBlockSegments(el, baseDir).forEach(function (item) { items.push(item); });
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
      }
    });
    return items;
  }

  function isBlankGlyph(g) {
    return g === ' ' || g === '\t' || g === '\n' || g === '　';
  }

  // EPUB 段落要素から、ルビ情報を保持してグループを取り出す。
  // 基底テキストの書記素位置でルビ範囲を記録する（エンジンの runs は
  // 改行を除く書記素と 1:1 に対応する）。
  function extractEpubGroups(container) {
    var glyphs = [];
    var rubyGroups = [];
    var glyphCount = 0;
    function appendText(s) {
      var parts = graphemeSegments(s.replace(/\u00A0/g, ' '));
      for (var i = 0; i < parts.length; i++) glyphs.push(parts[i]);
      glyphCount += parts.length;
    }
    function walk(node) {
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child.nodeType === 3) {
          appendText(child.textContent);
        } else if (child.nodeType === 1) {
          var tag = child.tagName;
          if (tag === 'BR') {
            glyphs.push('\n');
            glyphCount++;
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
            appendText(base);
            if (reading && glyphCount > start) {
              rubyGroups.push({ start: start, end: glyphCount, reading: reading });
            }
          } else if (tag === 'RT' || tag === 'RP') {
            // 単独の rt/rp は読みとして扱わない
          } else {
            walk(child);
          }
        }
      }
    }
    walk(container);
    // 段落分割（空行区切り）を書記素空間で行い、ルビ範囲を各段落へ移す
    var paras = [];
    var cur = [];
    var curStart = 0;
    function flushPara() {
      var s = 0;
      var e = cur.length;
      while (s < e && isBlankGlyph(cur[s])) s++;
      while (e > s && isBlankGlyph(cur[e - 1])) e--;
      if (e > s) {
        paras.push({ start: curStart + s, text: cur.slice(s, e).join('') });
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
    var groups = [paras.map(function (p) { return p.text; })];
    var rubies = paras.map(function (p) {
      var pEnd = p.start + graphemeSegments(p.text).length;
      return rubyGroups
        .filter(function (rg) { return rg.start >= p.start && rg.end <= pEnd; })
        .map(function (rg) {
          return { start: rg.start - p.start, end: rg.end - p.start, reading: rg.reading };
        });
    });
    return { groups: groups, rubies: rubies };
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

  // 1段落分の DOM（フォールバック表示＋エンジン描画先）
  function buildBlock(text, rubyGroups) {
    var blockEl = document.createElement('div');
    blockEl.className = 'vr-block';
    var fallback = document.createElement('div');
    fallback.className = 'vr-fallback';
    fallback.textContent = text;
    var stone = document.createElement('div');
    stone.className = 'vr-stone';
    stone.setAttribute('aria-hidden', 'true');
    blockEl.appendChild(fallback);
    blockEl.appendChild(stone);
    return {
      el: blockEl, fallback: fallback, stone: stone, text: text, handle: null,
      lastLayout: null, rubyGroups: rubyGroups || null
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
    back.className = envClass + (VERTICAL ? ' vr-mode-vertical' : ' vr-mode-horizontal');
    var flow = document.createElement('div');
    flow.id = 'vr-flow';
    flow.className = VERTICAL ? 'vr-vertical' : 'vr-horizontal';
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
    view.back.className = view.back.className.replace(/vr-mode-(vertical|horizontal)/, VERTICAL ? 'vr-mode-vertical' : 'vr-mode-horizontal');
    view.flow.className = VERTICAL ? 'vr-vertical' : 'vr-horizontal';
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
      if (VERTICAL) {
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
    if (VERTICAL) {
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
    var rubySize = CONFIG.fontSize * 0.5;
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
        placeRubySegment(layer, seg, segReading, rubySize);
      });
    });
    block.stone.appendChild(layer);
  }

  function placeRubySegment(layer, seg, chars, rubySize) {
    var first = seg[0].frame;
    var last = seg[seg.length - 1].frame;
    var i, span, cell, center;
    if (VERTICAL) {
      // 読みは本文列の右側（列間スペースの中央）に置く
      var pitch = CONFIG.fontSize * CONFIG.lineHeightScale;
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

  function renderView(view) {
    if (view.renderQueued) return;
    view.renderQueued = true;
    requestAnimationFrame(async function () {
      view.renderQueued = false;
      try {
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
        var height = view.flow.clientHeight;
        if (VERTICAL) {
          // 縦書きの安全マージン：エンジンはグリフのフレームが渡した高さに
          // 収まるよう列を組むが、実際の描画は baseline（frame の上端 +
          // fontSize - 0.12em。0.12 はエンジン内蔵の descent 比率）から
          // フォントの実メトリクスで描かれる。同梱フォントの descent は
          // 0.288em あるため描画下端はフレーム下端を超え、約物でフレームが
          // 半分に詰まる列末では超過は最大で約 0.67em に達する。フロー高さ
          // いっぱいに組むと、その超過分が #vr-flow の下端で切れてしまう
          // （実測：余裕が約 2.7px しかない）。渡す高さから fontSize * 0.75
          // を差し引き、描画全体が組版領域内に収まるようにする。
          height = Math.max(0, height - Math.ceil(CONFIG.fontSize * 0.75));
        }
        var width = view.flow.clientWidth;
        var successes = 0;
        view.blocks.forEach(function (block) {
          var options = {
            text: block.text,
            direction: VERTICAL ? 'tbRl' : 'lrTb',
            width: VERTICAL ? 'auto' : width,
            height: VERTICAL ? height : 'auto',
            fontSize: CONFIG.fontSize,
            lineHeightScale: CONFIG.lineHeightScale,
            letterSpacing: CONFIG.letterSpacing,
            fonts: {
              japanese: { family: CONFIG.fontFamily, scale: 1 },
              latin: { family: CONFIG.fontFamily, scale: CONFIG.latinScale }
            },
            kinsoku: true,
            punctuationMode: 'stone',
            dividesByWords: !!CONFIG.dividesByWords,
            allowsTateChuYoko: true
          };
          try {
            if (block.handle) {
              block.handle.update(options);
            } else {
              block.handle = mountStoneText(block.stone, Object.assign({}, options, {
                onLayout: function (layout) {
                  block.lastLayout = layout;
                  showStone(block);
                  drawRuby(block);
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
  // rubyGroupsList（任意）: 平坦化したブロック順に対応するルビ範囲の配列
  function setBlocks(view, groups, rubyGroupsList) {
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
        var rubies = rubyGroupsList ? rubyGroupsList[flatIndex] : null;
        flatIndex++;
        var block = buildBlock(text, rubies);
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
      var clamped = Math.max(0, Math.min(index, epub.paragraphs.length - 1));
      if (clamped === epub.index && qa.querySelector('#vr-epub-content')) return;
      epub.index = clamped;
      epubNotify('save/' + epub.index);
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
      ind.textContent = (epub.index + 1) + ' / ' + epub.paragraphs.length;
      ind.classList.add('vr-show');
      if (epubIndicatorTimer) clearTimeout(epubIndicatorTimer);
      epubIndicatorTimer = setTimeout(function () {
        ind.classList.remove('vr-show');
      }, 1100);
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
      if (VERTICAL) {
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
      epubTouch = { x: t.pageX, y: t.pageY, pos: snap.pos, max: snap.max };
    }

    function onEpubTouchEnd(e) {
      var start = epubTouch;
      epubTouch = null;
      if (!start || !epub || !epub.active) return;
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      var dx = t.pageX - start.x;
      var dy = t.pageY - start.y;
      var eps = 1;
      if (VERTICAL) {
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
      var blockRubies = null;
      if (epubContainer) {
        // EPUB 段落はルビ情報を保持したまま取り出す
        var extracted = extractEpubGroups(epubContainer);
        groups = extracted.groups;
        blockRubies = extracted.rubies;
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
      setBlocks(view, groups, blockRubies);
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
      exitEpub: exitEpub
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
    if (VERTICAL) {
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
  // Kotlin 側は「章（+章ファイルのパス）→ 画像（パス -> data URI）→ 開始」の
  // 順に渡す。章の受け付けが新しい本の先頭になるため、そこで画像マップを
  // リセットする（前の本の画像が残らないように）。
  window.__vrEpubAddChapter = function (html, base) {
    if (typeof html !== 'string' || !html) return;
    if (!epubPendingChapters.length) epubImages = {};
    epubPendingChapters.push({ html: html, base: base || '' });
  };

  window.__vrEpubAddImage = function (path, dataUri) {
    if (typeof path === 'string' && path && typeof dataUri === 'string' && dataUri) {
      epubImages[path] = dataUri;
    }
  };

  window.__vrEpubStart = function (payload) {
    if (!payload) return;
    if (document.getElementById('content')) {
      // 従来レビュアーでは開かない（入口は新レビュアーのみ）
      epubNotify('error/unsupported');
      return;
    }
    var paragraphs = [];
    epubPendingChapters.forEach(function (chapter) {
      extractParagraphsFromChapter(chapter).forEach(function (p) {
        paragraphs.push(p);
      });
    });
    epubPendingChapters = [];
    if (!paragraphs.length) {
      epubNotify('error/empty');
      return;
    }
    var startIndex = typeof payload.startIndex === 'number' ? payload.startIndex : 0;
    epub = {
      title: payload.title || '',
      paragraphs: paragraphs,
      index: Math.max(0, Math.min(startIndex, paragraphs.length - 1)),
      active: true
    };
    // 段落総数を Kotlin 側へ知らせる（トップ画面の一覧表示用）
    epubNotify('total/' + paragraphs.length);
    if (newEnv) {
      newEnv.enterEpub();
      epubNotify('save/' + epub.index);
    } else {
      // エンジン読み込み完了後に開始する
      epubPendingStart = true;
    }
  };

  window.__vrEpubStop = function () {
    if (newEnv) newEnv.exitEpub();
    epub = null;
    epubPendingStart = null;
    epubImages = {};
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
      }
    });
  }
})();
