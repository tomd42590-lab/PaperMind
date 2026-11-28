/* PaperMind 纯静态版 · 浏览器端 PDF 文字抽取
 *
 * 完全在浏览器里跑：vendor/pdf.js 是 pdfjs-dist 的浏览器构建，
 * 解析逻辑（双栏排序、断词合并、段落切分、页码过滤）和本地版 lib/pdf.mjs 一致。
 *
 * 全局暴露：window.PMPdf = { extractPdf, extractBase64, _test }
 */
(function () {
  'use strict';

  // 行尾连字符：判断是「断词」还是「复合词自带的连字符」
  var COMPOUND_WORDS = {
    a: 1, an: 1, the: 1, of: 1, to: 1, in: 1, on: 1, at: 1, by: 1, for: 1, and: 1,
    or: 1, as: 1, is: 1, it: 1, that: 1, this: 1, with: 1, from: 1, per: 1, via: 1,
    non: 1, pre: 1, post: 1, sub: 1, multi: 1, semi: 1, self: 1, cross: 1, well: 1,
    state: 1, real: 1, high: 1, low: 1, long: 1, short: 1, large: 1, small: 1, deep: 1,
    two: 1, three: 1, four: 1, five: 1, six: 1, end: 1, one: 1, all: 1, full: 1,
    half: 1, part: 1, time: 1, inter: 1, intra: 1, hyper: 1, ultra: 1, micro: 1,
    macro: 1, photo: 1, electro: 1
  };

  var pdfjsPromise = null;

  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(new URL('vendor/pdf.js', document.baseURI).href).then(function (mod) {
        try {
          mod.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.js', document.baseURI).href;
        } catch (e) {
          /* 老浏览器忽略 */
        }
        return mod;
      }).catch(function (err) {
        pdfjsPromise = null;
        throw new Error('PDF 解析模块加载失败：' + (err && err.message ? err.message : '网络或浏览器不支持'));
      });
    }
    return pdfjsPromise;
  }

  /**
   * @param {Uint8Array} data
   * @param {{maxPages?: number}} [options]
   * @returns {Promise<{text: string, pages: number, chars: number}>}
   */
  async function extractPdf(data, options) {
    var maxPages = (options && options.maxPages) || 80;
    var pdfjs = await loadPdfjs();
    var doc;
    try {
      doc = await pdfjs.getDocument({
        data: new Uint8Array(data),
        useSystemFonts: false,
        disableFontFace: true
      }).promise;
    } catch (err) {
      throw new Error('打不开这个 PDF（可能损坏、加密或是扫描图片版）');
    }

    try {
      var limit = Math.min(doc.numPages, Math.max(1, maxPages));
      var pageTexts = [];
      for (var pageNo = 1; pageNo <= limit; pageNo += 1) {
        try {
          var page = await doc.getPage(pageNo);
          var viewport = page.getViewport({ scale: 1 });
          var content = await page.getTextContent();
          pageTexts.push(extractPage(content.items, viewport));
          page.cleanup();
        } catch (e) {
          /* 单页坏了不影响其它页 */
        }
      }
      var text = pageTexts
        .map(function (t) { return String(t || '').trim(); })
        .filter(Boolean)
        .join('\n\n')
        .replace(/\n{3,}/g, '\n\n');
      if (!text) {
        throw new Error('这个 PDF 里没有抽出文字（可能是扫描图片版）');
      }
      return { text: text, pages: doc.numPages, chars: text.length };
    } finally {
      try {
        await doc.destroy();
      } catch (e) {
        /* ignore */
      }
    }
  }

  /** base64（不含 data: 前缀）→ {text,pages,chars} */
  async function extractBase64(base64) {
    var raw = String(base64 || '').replace(/^data:[^;,]*;base64,/i, '');
    if (!raw) {
      throw new Error('PDF 数据是空的');
    }
    var bin;
    try {
      bin = atob(raw);
    } catch (e) {
      throw new Error('PDF 数据不是合法的 base64');
    }
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i) & 0xff;
    }
    return extractPdf(bytes, { maxPages: 80 });
  }

  /* ------------------------------------------------------------------ */
  /* 以下是纯文字排版的还原逻辑（和本地版一致，暴露出来方便测试）        */
  /* ------------------------------------------------------------------ */

  function extractPage(pageItems, viewport) {
    var items = [];
    for (var i = 0; i < pageItems.length; i += 1) {
      var it = pageItems[i];
      if (!it || typeof it.str !== 'string' || it.str.length === 0) continue;
      if (it.str.trim().length === 0) continue;
      var x = it.transform[4];
      var y = it.transform[5];
      var size = Math.abs(it.transform[3]) || it.height || 10;
      items.push({ str: it.str, x: x, y: y, size: size, endX: x + (it.width || 0) });
    }
    if (items.length === 0) return '';

    var pageH = viewport.height;
    var pageW = viewport.width;

    // 1) 按 y 聚成「视觉带」
    items.sort(function (a, b) {
      return (b.y - a.y) || (a.x - b.x);
    });
    var bands = [];
    var band = null;
    for (var j = 0; j < items.length; j += 1) {
      var item = items[j];
      var tol = Math.max(1.6, item.size * 0.42);
      if (band && Math.abs(band.y - item.y) <= tol) {
        band.items.push(item);
      } else {
        band = { y: item.y, items: [item] };
        bands.push(band);
      }
    }

    // 2) 带内按 x 排序，大空隙切成段
    var lines = [];
    for (var b = 0; b < bands.length; b += 1) {
      var ordered = bands[b].items.slice().sort(function (p, q) { return p.x - q.x; });
      var seg = null;
      for (var k = 0; k < ordered.length; k += 1) {
        var cur = ordered[k];
        var gapThreshold = Math.max(6, cur.size * 1.15);
        if (!seg || cur.x - seg.endX > gapThreshold) {
          seg = { y: bands[b].y, x0: cur.x, endX: cur.endX, text: cur.str, size: cur.size };
          lines.push(seg);
        } else {
          if (!/\s$/.test(seg.text) && !/^\s/.test(cur.str) && cur.x - seg.endX > cur.size * 0.18) {
            seg.text += ' ';
          }
          seg.text += cur.str;
          seg.endX = cur.endX;
        }
      }
    }

    // 3) 归一化 + 丢噪声
    var built = [];
    for (var m = 0; m < lines.length; m += 1) {
      var line = lines[m];
      var text = line.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (!/[A-Za-z\u4e00-\u9fff]/.test(text)) continue;
      built.push({ y: line.y, x0: line.x0, size: line.size, text: text });
    }

    // 4) 页码 / arXiv 页眉
    var cleaned = built.filter(function (l) {
      if (/^\d{1,4}$/.test(l.text) && (l.y < pageH * 0.08 || l.y > pageH * 0.92)) return false;
      if (/^arXiv:\d{4}\.\d{4,5}(v\d+)?/i.test(l.text)) return false;
      return true;
    });

    // 5) 双栏检测
    var splitAt = detectColumnSplit(cleaned, pageW);
    if (splitAt !== null) {
      var left = cleaned.filter(function (l) { return l.x0 < splitAt; });
      var right = cleaned.filter(function (l) { return l.x0 >= splitAt; });
      return [buildColumnText(left), buildColumnText(right)].filter(Boolean).join('\n\n');
    }
    return buildColumnText(cleaned);
  }

  function detectColumnSplit(lines, pageW) {
    if (lines.length < 8) return null;
    var set = {};
    var xs = [];
    for (var i = 0; i < lines.length; i += 1) {
      var v = Math.round(lines[i].x0);
      if (!set[v]) {
        set[v] = 1;
        xs.push(v);
      }
    }
    xs.sort(function (a, b) { return a - b; });

    var best = null;
    for (var j = 1; j < xs.length; j += 1) {
      var gap = xs[j] - xs[j - 1];
      if (gap < 25) continue;
      var cut = (xs[j - 1] + xs[j]) / 2;
      if (cut < pageW * 0.25 || cut > pageW * 0.75) continue;

      var right = lines.filter(function (l) { return l.x0 >= xs[j]; });
      if (right.length < 4 || right.length / lines.length < 0.35) continue;

      var band = lines.filter(function (l) { return l.x0 >= xs[j] && l.x0 <= xs[j] + 40; });
      if (band.length < 4 || band.length / right.length < 0.3) continue;

      if (!best || gap > best.gap) best = { gap: gap, cut: cut };
    }
    return best ? best.cut : null;
  }

  function buildColumnText(lines) {
    var ordered = lines.slice().sort(function (a, b) { return b.y - a.y; });
    if (ordered.length === 0) return '';

    var gaps = [];
    for (var i = 1; i < ordered.length; i += 1) gaps.push(ordered[i - 1].y - ordered[i].y);
    gaps.sort(function (a, b) { return a - b; });
    var medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 12;
    var paraGap = Math.max(medianGap * 1.55, medianGap + 6);

    var paragraphs = [];
    var current = '';
    var prev = null;
    for (var k = 0; k < ordered.length; k += 1) {
      var line = ordered[k];
      if (!current) {
        current = line.text;
        prev = line;
        continue;
      }
      var gap = prev.y - line.y;
      var endsWithHyphen = /-\s*$/.test(current);
      var lastWord = current.trim().split(/\s+/).pop() || '';
      var fragment = lastWord.replace(/-+$/, '').toLowerCase();
      var nextToken = line.text.split(/\s+/)[0] || '';
      var isCompound = endsWithHyphen && (
        !!COMPOUND_WORDS[fragment] || fragment.indexOf('-') !== -1 ||
        nextToken.indexOf('-') !== -1 || /^[A-Z]/.test(nextToken)
      );
      var softHyphen = endsWithHyphen && !isCompound && /^[a-z]/.test(line.text);

      if (gap > paraGap) {
        paragraphs.push(current);
        current = line.text;
      } else if (softHyphen) {
        current = current.replace(/-\s*$/, '') + line.text;
      } else if (isCompound) {
        current = current + line.text;
      } else {
        current = current + ' ' + line.text;
      }
      prev = line;
    }
    if (current) paragraphs.push(current);

    return paragraphs
      .map(function (p) {
        return p.replace(/\s+/g, ' ').replace(/([a-z])-\s+([a-z])/g, '$1-$2').trim();
      })
      .filter(function (p) { return p.length > 1; })
      .join('\n\n');
  }

  window.PMPdf = {
    extractPdf: extractPdf,
    extractBase64: extractBase64,
    _test: {
      extractPage: extractPage,
      detectColumnSplit: detectColumnSplit,
      buildColumnText: buildColumnText
    }
  };
})();
