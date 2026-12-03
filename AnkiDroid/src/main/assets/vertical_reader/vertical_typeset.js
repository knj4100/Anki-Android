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
//   で監視し、差し替えのたびに組み直す。スクロールは組版コンテナの内側だけで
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
      dividesByWords: false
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
  function splitGroups(text) {
    var groups = [];
    var parts = text.split(ANSWER_SENTINEL);
    for (var i = 0; i < parts.length; i++) {
      var paras = [];
      var rawParas = parts[i].split(/\n{2,}/);
      for (var j = 0; j < rawParas.length; j++) {
        var t = rawParas[j].trim();
        if (t) paras.push(t);
      }
      if (paras.length) groups.push(paras);
    }
    return groups;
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

  // 1段落分の DOM（フォールバック表示＋エンジン描画先）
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
    return { back: back, flow: flow, wrap: wrap, blocks: [], groups: [], renderQueued: false };
  }

  // モード切替時にビューのクラス（方向）を現在の設定へ合わせる
  function syncViewMode(view) {
    view.back.className = view.back.className.replace(/vr-mode-(vertical|horizontal)/, VERTICAL ? 'vr-mode-vertical' : 'vr-mode-horizontal');
    view.flow.className = VERTICAL ? 'vr-vertical' : 'vr-horizontal';
  }

  function renderView(view) {
    if (view.renderQueued) return;
    view.renderQueued = true;
    requestAnimationFrame(async function () {
      view.renderQueued = false;
      if (!mountStoneText) {
        view.blocks.forEach(showFallback);
        view.wrap.style.opacity = '1';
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
          dividesByWords: !!CONFIG.dividesByWords,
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
      // 表裏・カード切替時のフェードイン（CSS transition 前提）
      view.wrap.style.opacity = '1';
    });
  }

  // グループ群を組み立て直す（グループ間にだけ区切り線を入れる）
  function setBlocks(view, groups) {
    view.blocks.forEach(destroyBlock);
    view.blocks = [];
    view.groups = groups;
    view.wrap.replaceChildren();
    view.wrap.style.opacity = '0';
    groups.forEach(function (paras, groupIndex) {
      if (groupIndex > 0) {
        var divider = document.createElement('div');
        divider.className = 'vr-divider';
        view.wrap.appendChild(divider);
      }
      paras.forEach(function (text) {
        var block = buildBlock(text);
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
    var mutating = false;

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

    // #qa 直下にある元の内容ノードを #vr-source へ移す。
    // reviewer.js の差し替え（innerHTML 再設定）で自前要素ごと消えた場合は
    // 作り直してから移す。追記（裏面など）されたノードも順序どおりに移る。
    function collectOriginalNodes() {
      ensureSource();
      mutating = true;
      var nodes = Array.prototype.slice.call(qa.childNodes);
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n.id === 'vr-back' || n.id === 'vr-source') continue;
        source.appendChild(n);
      }
      mutating = false;
    }

    function teardown() {
      if (view) {
        view.blocks.forEach(destroyBlock);
        view.back.remove();
        view = null;
      }
      if (source) {
        // 元の内容を #qa 直下へ戻してから自前要素を取り除く
        mutating = true;
        while (source.firstChild) {
          qa.insertBefore(source.firstChild, source);
        }
        source.remove();
        source = null;
        mutating = false;
      }
      signature = null;
      qa.classList.remove('vr-on');
      document.documentElement.classList.remove('vr-active');
    }

    function check() {
      if (!ENABLED) {
        teardown();
        return;
      }
      collectOriginalNodes();
      var sig = signatureOf(source);
      if (sig === signature && view) return;
      signature = sig;
      if (hasBlockingContent(source)) {
        teardown();
        return;
      }
      var groups = splitGroups(extractText(source));
      if (!groups.length) {
        teardown();
        return;
      }
      if (!view) {
        view = createView('vr-env-new');
        qa.appendChild(view.back);
      } else {
        syncViewMode(view);
      }
      qa.classList.add('vr-on');
      document.documentElement.classList.add('vr-active');
      setBlocks(view, groups);
      renderView(view);
    }

    window.addEventListener('resize', function () {
      if (view) renderView(view);
    });

    var observer = new MutationObserver(function () {
      if (mutating) return;
      check();
    });
    observer.observe(qa, { childList: true });
    check();

    return {
      reapply: function () {
        // 設定変更時：現在の内容を新しい設定で組み直す
        signature = null;
        if (view) syncViewMode(view);
        check();
        if (view) renderView(view);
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

  var content = document.getElementById('content');
  var qa = document.getElementById('qa');
  if (content) {
    if (ENABLED) {
      engineReady.then(function () { initClassic(content); });
    }
  } else if (qa) {
    engineReady.then(function () { newEnv = initNew(qa); });
  }
})();
