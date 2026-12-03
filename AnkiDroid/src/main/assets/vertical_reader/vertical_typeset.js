// カード表示エリアの本文テキストを、その場で stone-engine.js で組版に置き換える
// スクリプト。カードHTML（従来レビュアー）／シェルHTML（新レビュアー）の末尾に
// 差し込まれる。設定は Kotlin 側が window.__vrConfig に埋め込む。
// 画像・音声・入力欄などを含む複雑なカードでは何もせず、通常表示のままにする。
//
// 環境は2種類:
// - 従来レビュアー: #content があり、カードごとにページが読み直される。1回だけ組版する。
//   スクロールはページ（WebView）自体に任せ、縦書きでは文書を rtl にして
//   右端起点にする（通常の横長カードと同じスクロール／ジェスチャー挙動になる）。
// - 新レビュアー: #qa があり、内容は JS で差し替えられる。#qa の childList を
//   MutationObserver で監視し、差し替えのたびに組み直す。スクロールは
//   組版コンテナの内側で完結させ、新レビュアーのジェスチャー判定
//   （getScrollDirection）にスクロール可能要素として認識させる。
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
      paddingX: 24
    },
    window.__vrConfig || {}
  );

  if (CONFIG.mode !== 'vertical' && CONFIG.mode !== 'horizontal') return;
  var VERTICAL = CONFIG.mode === 'vertical';

  // CSS 変数へ設定を反映する（余白・フォント・文字サイズ・行間・文字間）
  var rootStyle = document.documentElement.style;
  rootStyle.setProperty('--vr-pad-y', CONFIG.paddingY + 'px');
  rootStyle.setProperty('--vr-pad-x', CONFIG.paddingX + 'px');
  rootStyle.setProperty('--vr-font-family', CONFIG.fontFamily);
  rootStyle.setProperty('--vr-font-size', CONFIG.fontSize + 'px');
  rootStyle.setProperty('--vr-line-height', String(CONFIG.lineHeightScale));
  rootStyle.setProperty('--vr-letter-spacing', CONFIG.letterSpacing + 'px');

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
    return !!clone.querySelector(BLOCKING_SELECTOR);
  }

  // テキストを表／裏のブロックに分ける。区切りがなければ1ブロック。
  function splitBlocks(text) {
    var parts = text.split(ANSWER_SENTINEL);
    var blocks = [];
    for (var i = 0; i < parts.length; i++) {
      var t = parts[i].trim();
      if (t) blocks.push(t);
    }
    return blocks;
  }

  var mountStoneText = null;
  var engineFailed = false;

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

  // 1ブロック分の DOM（フォールバック表示＋エンジン描画先）
  function buildBlock(text) {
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
    return { el: blockEl, fallback: fallback, stone: stone, text: text, handle: null };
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
    return { back: back, flow: flow, wrap: wrap, blocks: [], renderQueued: false };
  }

  function renderView(view) {
    if (view.renderQueued) return;
    view.renderQueued = true;
    requestAnimationFrame(async function () {
      view.renderQueued = false;
      if (!mountStoneText) {
        view.blocks.forEach(showFallback);
        return;
      }
      var sample = view.blocks.map(function (b) { return b.text; }).join('').slice(0, 200);
      try {
        // Canvas計測の前にフォント読み込みを待つ（PoCと同じ手順）
        await document.fonts.load(CONFIG.fontSize + 'px "' + CONFIG.fontFamilyName + '"', sample || 'あ');
      } catch (e) { /* 端末フォントで継続 */ }
      var height = view.flow.clientHeight;
      var width = view.flow.clientWidth;
      view.blocks.forEach(function (block) {
        var options = {
          text: block.text,
          direction: VERTICAL ? 'tbRl' : 'lrTb',
          width: VERTICAL ? 'auto' : width,
          height: VERTICAL ? height : 'auto',
          fontSize: CONFIG.fontSize,
          lineHeightScale: CONFIG.lineHeightScale,
          letterSpacing: CONFIG.letterSpacing,
          fonts: { japanese: { family: CONFIG.fontFamily }, latin: { family: CONFIG.fontFamily } },
          kinsoku: true,
          punctuationMode: 'stone',
          dividesByWords: false,
          allowsTateChuYoko: true
        };
        try {
          if (block.handle) {
            block.handle.update(options);
          } else {
            block.handle = mountStoneText(block.stone, Object.assign({}, options, {
              onLayout: function () { showStone(block); }
            }));
          }
          showStone(block);
        } catch (e) {
          destroyBlock(block);
          block.stone.replaceChildren();
          showFallback(block);
        }
      });
      if (VERTICAL) {
        view.flow.scrollLeft = 0;
      } else {
        view.flow.scrollTop = 0;
      }
    });
  }

  // ブロック群を組み立て直す（区切りがあれば間に区切り線を入れる）
  function setBlocks(view, texts) {
    view.blocks.forEach(destroyBlock);
    view.blocks = [];
    view.wrap.replaceChildren();
    texts.forEach(function (text, index) {
      if (index > 0) {
        var divider = document.createElement('div');
        divider.className = 'vr-divider';
        view.wrap.appendChild(divider);
      }
      var block = buildBlock(text);
      view.blocks.push(block);
      view.wrap.appendChild(block.el);
    });
    renderView(view);
  }

  // ---- 従来レビュアー（#content、カードごとにページ再読込） ----
  function initClassic(content) {
    var inner = content.querySelector('#qa') || content;
    if (hasBlockingContent(inner)) return;
    var texts = splitBlocks(extractText(inner));
    if (!texts.length) return;
    var view = createView('vr-env-classic');
    content.style.display = 'none';
    content.parentNode.insertBefore(view.back, content.nextSibling);
    if (VERTICAL) {
      // 文書を rtl にし、ページスクロールの起点を右端にする
      document.documentElement.dir = 'rtl';
    }
    setBlocks(view, texts);
    window.addEventListener('resize', function () { renderView(view); });
    renderView(view);
  }

  // ---- 新レビュアー（#qa、内容は JS で差し替え） ----
  function signatureOf(qa) {
    var clone = qa.cloneNode(true);
    var own = clone.querySelector('#vr-back');
    if (own) own.remove();
    var html = clone.innerHTML;
    var hash = 0;
    for (var i = 0; i < html.length; i++) {
      hash = (hash * 31 + html.charCodeAt(i)) | 0;
    }
    return html.length + ':' + hash;
  }

  function initNew(qa) {
    var view = null;
    var signature = null;

    function teardown() {
      if (view) {
        view.blocks.forEach(destroyBlock);
        view.back.remove();
        view = null;
      }
      qa.classList.remove('vr-on');
    }

    function check() {
      var sig = signatureOf(qa);
      if (sig === signature) return;
      signature = sig;
      if (hasBlockingContent(qa)) {
        teardown();
        return;
      }
      var texts = splitBlocks(extractText(qa));
      if (!texts.length) {
        teardown();
        return;
      }
      // 内容の差し替え（innerHTML の再設定）で自前コンテナごと消えている
      // ことがある。その場合は破棄して作り直す。
      if (view && !qa.contains(view.back)) {
        view.blocks.forEach(destroyBlock);
        view = null;
      }
      if (!view) {
        view = createView('vr-env-new');
        qa.appendChild(view.back);
      }
      qa.classList.add('vr-on');
      setBlocks(view, texts);
      renderView(view);
    }

    window.addEventListener('resize', function () {
      if (view) renderView(view);
    });

    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var nodes = Array.prototype.slice.call(mutations[i].addedNodes)
          .concat(Array.prototype.slice.call(mutations[i].removedNodes));
        var onlyOwn = nodes.length > 0 && nodes.every(function (n) { return n.id === 'vr-back'; });
        if (!onlyOwn) {
          check();
          return;
        }
      }
    });
    observer.observe(qa, { childList: true });
    check();
  }

  var engineReady = loadEngine();

  var content = document.getElementById('content');
  var qa = document.getElementById('qa');
  if (content) {
    engineReady.then(function () { initClassic(content); });
  } else if (qa) {
    engineReady.then(function () { initNew(qa); });
  }
})();
