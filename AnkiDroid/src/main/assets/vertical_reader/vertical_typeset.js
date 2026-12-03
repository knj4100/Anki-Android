// カード表示エリア（#content）の本文テキストを、その場で stone-engine.js で
// 縦書き組版に置き換えるスクリプト。カードHTMLの末尾に差し込まれる。
// 画像・音声・入力欄などを含む複雑なカードでは何もせず、通常表示のままにする。
(function () {
  'use strict';

  // 既定の組版設定（ユーザー確定値）
  var SETTINGS = {
    fontSize: 18,
    lineHeightScale: 2.0,
    letterSpacing: 0.5,
    family: '"Zen Kaku Gothic New", "Noto Sans JP", "Shippori Mincho", sans-serif'
  };

  // 組版対象外とする要素（見つかったら通常表示にフォールバック）
  var BLOCKING_SELECTOR = [
    'img', 'video', 'audio', 'input', 'textarea', 'select', 'button',
    'iframe', 'object', 'embed', 'svg', 'canvas', 'table',
    '.replaybutton', '.soundLink', 'a.hint'
  ].join(', ');

  var BLOCK_TAGS = 'div, p, li, ul, ol, h1, h2, h3, h4, h5, h6, section, article, blockquote, hr, tr, pre';

  function extractText(content) {
    var clone = content.cloneNode(true);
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

  var content = document.getElementById('content');
  if (!content) return;
  if (content.querySelector(BLOCKING_SELECTOR)) return;
  var cardText = extractText(content);
  if (!cardText) return;

  // 縦書き表示用のコンテナを #content の直後に差し込み、元の表示と差し替える
  var back = document.createElement('div');
  back.id = 'vr-back';
  back.innerHTML =
    '<div id="vr-flow" class="vertical" role="region" aria-label="カードのテキスト" tabindex="0">' +
    '<div id="vr-content">' +
    '<div id="vr-fallback"></div>' +
    '<div id="vr-stone" aria-hidden="true"></div>' +
    '</div></div>';
  content.style.display = 'none';
  content.parentNode.insertBefore(back, content.nextSibling);

  var flow = document.getElementById('vr-flow');
  var fallback = document.getElementById('vr-fallback');
  var stoneText = document.getElementById('vr-stone');
  fallback.textContent = cardText;

  var mountStoneText = null;
  var stoneHandle = null;
  var renderQueued = false;

  function showFallback() {
    fallback.classList.remove('vr-visually-hidden');
  }
  function showStone() {
    fallback.classList.add('vr-visually-hidden');
  }

  function render() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(async function () {
      renderQueued = false;
      if (!mountStoneText) { showFallback(); return; }
      var height = flow.clientHeight;
      if (!height) { showFallback(); return; }
      try {
        // Canvas計測の前にフォント読み込みを待つ（PoCと同じ手順）
        await document.fonts.load(SETTINGS.fontSize + 'px "Zen Kaku Gothic New"', cardText || 'あ');
      } catch (e) { /* 端末フォントで継続 */ }
      var options = {
        text: cardText,
        direction: 'tbRl',
        width: 'auto',
        height: height,
        fontSize: SETTINGS.fontSize,
        lineHeightScale: SETTINGS.lineHeightScale,
        letterSpacing: SETTINGS.letterSpacing,
        fonts: { japanese: { family: SETTINGS.family }, latin: { family: SETTINGS.family } },
        kinsoku: true,
        punctuationMode: 'stone',
        dividesByWords: false,
        allowsTateChuYoko: true
      };
      try {
        if (stoneHandle) {
          stoneHandle.update(options);
        } else {
          stoneHandle = mountStoneText(stoneText, Object.assign({}, options, {
            onLayout: function () { showStone(); }
          }));
        }
        showStone();
        flow.scrollLeft = 0;
      } catch (e) {
        if (stoneHandle) { try { stoneHandle.destroy(); } catch (ignored) {} stoneHandle = null; }
        stoneText.replaceChildren();
        showFallback();
      }
    });
  }

  var bundleSource = document.getElementById('stone-bundle').textContent;
  import(URL.createObjectURL(new Blob([bundleSource], { type: 'text/javascript' })))
    .then(function (engine) { mountStoneText = engine.mountStoneText; render(); })
    .catch(function () { showFallback(); });

  window.addEventListener('resize', render);
  render();
})();
