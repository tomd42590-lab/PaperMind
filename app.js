'use strict';
/* =========================================================================
 * PaperMind · 纯静态版前端（无后端、无框架、无 CDN）
 *
 * 所有能力都由 lib/ 下的经典脚本提供，页面启动时通过 window 全局对象拿到：
 *   window.PMTranslate  lib/translate.js  translateText(text) -> { translation, terms }
 *   window.PMSearch     lib/search.js     search / importPaper   -> 搜索结果 / PDF 文本
 *   window.PMTerms      lib/terms.js      extract / explain / findRelevant
 *   window.PMPdf        lib/pdf.js        extractBase64         -> { text, pages, chars }
 *
 * app.js 内部统一走 staticApi(path, payload) 分发，入参与返回形状和
 * 以前的本地后端版 /api/* 保持一致，所以上层的 UI 逻辑不需要改。
 *
 * 安全约定：接口返回的所有文本只用 textContent 写入 DOM，
 *          本文件不出现 innerHTML，避免 XSS。
 * ========================================================================= */

(function () {
  /* ------------------------------------------------------------ 常量 */

  var MAX_CONCURRENCY = 3;                       // 同时翻译的段落数上限
  var FONT_KEY = 'paper-translator.fontSize';    // localStorage 键
  var LANG_KEY = 'paper-translator.langMode';
  var FONT_MIN = 14;
  var FONT_MAX = 24;
  var FONT_DEFAULT = 17;
  var FONT_STEP = 1;

  var PDF_MAX_BYTES = 15 * 1024 * 1024;          // 浏览器上传上限（再大 base64 内存吃不消）
  var PDF_WARN_BYTES = 8 * 1024 * 1024;          // 超过这个体积先提示慢

  var PAPER_TEXT_MAX = 60000;                    // 问论文检索用的原文上限（与契约一致）
  var SEARCH_LIMIT = 8;                          // 搜索结果条数
  var SOURCE_KEY = 'papermind.searchSource';     // 搜索来源（localStorage）
  // 示例搜索词按来源区分：arXiv 支持 ID，OpenAlex 只按关键词检索
  var SEARCH_SAMPLES = {
    arxiv: ['attention is all you need', 'vision transformer', '1706.03762'],
    openalex: ['attention is all you need', 'graph neural network', 'diffusion model']
  };

  var LONG_TEXT_SEGMENTS = 30;                   // 段落数超过这个数先让用户确认

  // 纯静态版：用 file:// 直接打开时，浏览器会限制大部分跨域请求
  var FILE_HINT = '用 file:// 直接打开时，浏览器的跨域限制可能让翻译 / 搜索 / 导入失败；建议用 http(s) 打开（例如 GitHub Pages），或起一个本地静态服务器。';

  // 「载入示例」用的 Attention is all you need 摘要英文原文（按句意分成三段，便于演示分段翻译）
  var SAMPLE_TEXT = [
    'The dominant sequence transduction models are based on complex recurrent ' +
      'or convolutional neural networks that include an encoder and a decoder. ' +
      'The best performing models also connect the encoder and decoder through ' +
      'an attention mechanism.',
    'We propose a new simple network architecture, the Transformer, based solely ' +
      'on attention mechanisms, dispensing with recurrence and convolutions ' +
      'entirely. Experiments on two machine translation tasks show these models ' +
      'to be superior in quality while being more parallelizable and requiring ' +
      'significantly less time to train.',
    'Our model achieves 28.4 BLEU on the WMT 2014 English-to-German translation ' +
      'task, improving over the existing best results, including ensembles, by ' +
      'over 2 BLEU. We show that the Transformer generalizes well to other tasks ' +
      'by applying it successfully to English constituency parsing both with ' +
      'large and limited training data.'
  ].join('\n\n');

  /* ------------------------------------------------------------ DOM 引用 */

  function byId(id) {
    return document.getElementById(id);
  }

  var ui = {
    // 首页：arXiv 搜索
    searchForm: byId('search-form'),
    searchInput: byId('search-input'),
    btnSearch: byId('btn-search'),
    searchSamples: byId('search-samples'),
    searchStatus: byId('search-status'),
    searchResults: byId('search-results'),
    searchSources: byId('search-sources'),
    btnSourceArxiv: byId('btn-source-arxiv'),
    btnSourceOpenAlex: byId('btn-source-openalex'),
    // 首页：手动粘贴 / 上传
    viewInput: byId('view-input'),
    envNotice: byId('env-notice'),
    text: byId('paper-text'),
    charCount: byId('char-count'),
    btnPdf: byId('btn-pdf'),
    btnSample: byId('btn-sample'),
    btnTranslate: byId('btn-translate'),
    pdfStatus: byId('pdf-status'),
    filePdf: byId('file-pdf'),
    // 阅读视图
    viewReader: byId('view-reader'),
    progressText: byId('progress-text'),
    progressFill: byId('progress-fill'),
    btnBack: byId('btn-back'),
    btnAsk: byId('btn-ask'),
    btnTerms: byId('btn-terms'),
    btnLang: byId('btn-lang'),
    btnFontDec: byId('btn-font-dec'),
    btnFontInc: byId('btn-font-inc'),
    fontSizeLabel: byId('font-size-label'),
    btnCopy: byId('btn-copy'),
    btnExport: byId('btn-export'),
    segments: byId('segments'),
    // 抽屉
    drawer: byId('drawer'),
    drawerPanel: byId('drawer-panel'),
    drawerBackdrop: byId('drawer-backdrop'),
    drawerTitle: byId('drawer-title'),
    drawerClose: byId('drawer-close'),
    drawerSearchWrap: byId('drawer-search-wrap'),
    drawerSearch: byId('drawer-search'),
    drawerBody: byId('drawer-body'),
    // 问论文的输入区
    askComposer: byId('ask-composer'),
    askInput: byId('ask-input'),
    askSend: byId('btn-ask-send'),
    askHint: byId('ask-hint'),
    askClear: byId('btn-ask-clear'),
    // AI 设置（自备 DeepSeek Key）
    btnLlmSettings: byId('btn-llm-settings'),
    llmSettings: byId('llm-settings'),
    llmKeyInput: byId('llm-key-input'),
    btnLlmSave: byId('btn-llm-save'),
    btnLlmClear: byId('btn-llm-clear'),
    llmKeyStatus: byId('llm-key-status'),
    // 提示条
    toast: byId('toast')
  };

  /* ------------------------------------------------------------ 状态 */

  var state = {
    view: 'input',                 // 'input' | 'reader'
    segments: [],                  // { index, en, zh, terms, status, error, el }
    langMode: 'both',              // 'both' | 'zh'
    fontSize: FONT_DEFAULT,
    running: false,                // 是否有一轮翻译正在进行
    isFileProtocol: window.location.protocol === 'file:',
    drawerMode: 'none',            // 'none' | 'term' | 'library' | 'ask'
    currentTerm: null,             // { term, context } 供抽屉重试
    paperText: '',                 // 本次翻译用的完整原文（截断到 60000），问答的 paperText
    paperTitle: '',                // 来自 arXiv 导入时记一下标题（导出/问答用）
    search: {                      // 首页搜索状态
      query: '',
      source: 'arxiv',             // 'arxiv' | 'openalex'
      loading: false,
      items: [],
      error: ''
    },
    ask: {                         // 问论文状态
      messages: [],                // { role: 'user'|'assistant', content, error, pending }
      sending: false
    }
  };

  var termCache = new Map();       // key -> { promise, data }
  var drawerReqId = 0;             // 抽屉请求令牌，避免旧请求覆盖新内容
  var lastFocus = null;
  var drawerCloseTimer = null;
  var toastTimer = null;
  var toastHideTimer = null;
  var pdfTicker = null;

  /* ------------------------------------------------------------ 通用工具 */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function clear(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function str(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function errMessage(err) {
    if (err && typeof err.message === 'string' && err.message) {
      return err.message;
    }
    return '未知错误';
  }

  function readSetting(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function writeSetting(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      // 隐私模式 / 存储被禁用时忽略，不影响使用
    }
  }

  function two(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function fileStamp(date) {
    return date.getFullYear() + two(date.getMonth() + 1) + two(date.getDate()) +
      '-' + two(date.getHours()) + two(date.getMinutes());
  }

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) {
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }
    if (bytes >= 1024) {
      return Math.round(bytes / 1024) + ' KB';
    }
    return bytes + ' B';
  }

  // 简单字符串哈希（djb2），用来给「term + 段落」做缓存 key，避免把整段原文当 key
  function hashString(source) {
    var h = 5381;
    for (var i = 0; i < source.length; i += 1) {
      h = ((h * 33) ^ source.charCodeAt(i)) >>> 0;
    }
    return h.toString(36);
  }

  function termCacheKey(term, context) {
    return term.toLowerCase() + '|' + hashString(context || '');
  }

  /* ------------------------------------------------------------ 提示条 / 状态行 */

  function showToast(message, kind) {
    if (!ui.toast) {
      return;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    ui.toast.textContent = String(message || '');
    ui.toast.className = 'toast is-visible' + (kind ? ' toast-' + kind : '');
    ui.toast.hidden = false;
    toastTimer = setTimeout(function () {
      ui.toast.classList.remove('is-visible');
      toastHideTimer = setTimeout(function () {
        ui.toast.hidden = true;
        toastHideTimer = null;
      }, 200);
      toastTimer = null;
    }, 2800);
  }

  function setPdfStatus(message, kind) {
    if (!ui.pdfStatus) {
      return;
    }
    if (!message) {
      ui.pdfStatus.hidden = true;
      ui.pdfStatus.textContent = '';
      return;
    }
    ui.pdfStatus.textContent = message;
    ui.pdfStatus.className = 'status' + (kind ? ' status-' + kind : '');
    ui.pdfStatus.hidden = false;
  }

  /* ------------------------------------------------------------ 静态接口层 */
  // 纯静态版没有后端：能力全部来自 lib/ 下暴露的全局模块。
  // staticApi 的入参与返回形状和本地版的 /api/* 完全一致，上层 UI 逻辑不用改。

  function requireModule(name) {
    var mod = window[name];
    if (!mod || typeof mod !== 'object') {
      throw new Error('页面脚本没有加载完整（缺少 ' + name + '），请刷新重试');
    }
    return mod;
  }

  function requireMethod(name, method) {
    var mod = requireModule(name);
    if (typeof mod[method] !== 'function') {
      throw new Error(name + ' 缺少 ' + method + ' 方法，请刷新重试');
    }
    return mod;
  }

  // 把 "/api/xxx?a=1&b=2" 拆成 { route, params }
  function parseApiPath(path) {
    var raw = String(path || '');
    var qIndex = raw.indexOf('?');
    var route = qIndex === -1 ? raw : raw.slice(0, qIndex);
    var params = {};
    if (qIndex !== -1) {
      raw.slice(qIndex + 1).split('&').forEach(function (pair) {
        if (!pair) {
          return;
        }
        var eq = pair.indexOf('=');
        var key = eq === -1 ? pair : pair.slice(0, eq);
        var value = eq === -1 ? '' : pair.slice(eq + 1);
        try {
          params[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
        } catch (err) {
          params[key] = value;
        }
      });
    }
    return { route: route, params: params };
  }

  // PDF：lib/pdf.js 暴露 extractBase64(base64String)（纯 base64 字符串，不带 data: 前缀）
  async function extractPdfBase64(base64) {
    var pdf = requireMethod('PMPdf', 'extractBase64');
    return await pdf.extractBase64(base64);
  }

  // 把 /api/* 的调用分发到浏览器端模块
  async function staticApi(path, payload) {
    try {
      var parsed = parseApiPath(path);
      var route = parsed.route;
      var params = parsed.params;
      var body = payload || {};

      if (route === '/api/translate') {
        var translateApi = requireMethod('PMTranslate', 'translateText');
        var termsModule = requireModule('PMTerms');
        var sourceText = String(body.text || '');
        var translation = await translateApi.translateText(sourceText);
        return {
          translation: translation,
          terms: typeof termsModule.extract === 'function'
            ? termsModule.extract(sourceText)
            : []
        };
      }

      if (route === '/api/term') {
        var termText = String(body.term || '');
        var termContext = String(body.context || '');
        var llmForTerm = getLlm();
        if (llmForTerm && typeof llmForTerm.explainTerm === 'function' && llmHasKey()) {
          try {
            return await llmForTerm.explainTerm(termText, termContext);
          } catch (termLlmError) {
            // AI 失败自动回退维基百科，并在文案里说明原因
            var fallbackTermData = await requireMethod('PMTerms', 'explain')
              .explain(termText, termContext);
            return prefixExplain(fallbackTermData,
              '（AI 解释失败：' + errMessage(termLlmError) + '，以下来自维基百科）\n\n');
          }
        }
        return await requireMethod('PMTerms', 'explain').explain(termText, termContext);
      }

      if (route === '/api/ask') {
        var questionText = String(body.question || '');
        var paperText = String(body.paperText || '');
        var askLimit = parseInt(params.limit, 10);
        var askOptions = Number.isFinite(askLimit) && askLimit > 0 ? { limit: askLimit } : {};
        var llmForAsk = getLlm();
        if (llmForAsk && typeof llmForAsk.ask === 'function' && llmHasKey()) {
          try {
            return await llmForAsk.ask(questionText, paperText);
          } catch (askLlmError) {
            var fallbackAskData = await requireMethod('PMTerms', 'findRelevant')
              .findRelevant(questionText, paperText, askOptions);
            return {
              answer: '（AI 回答失败：' + errMessage(askLlmError) +
                '，以下是原文检索结果）\n\n' +
                String(fallbackAskData && fallbackAskData.answer ? fallbackAskData.answer : ''),
              hits: fallbackAskData && fallbackAskData.hits ? fallbackAskData.hits : []
            };
          }
        }
        return await requireMethod('PMTerms', 'findRelevant')
          .findRelevant(questionText, paperText, askOptions);
      }

      if (route === '/api/pdf') {
        return await extractPdfBase64(String(body.data || ''));
      }

      if (route === '/api/arxiv/search' || route === '/api/openalex/search') {
        var searchApi = requireMethod('PMSearch', 'search');
        var searchSource = route === '/api/arxiv/search' ? 'arxiv' : 'openalex';
        var searchLimit = parseInt(params.limit, 10);
        return await searchApi.search(String(params.q || ''), {
          source: searchSource,
          limit: Number.isFinite(searchLimit) && searchLimit > 0 ? searchLimit : SEARCH_LIMIT
        });
      }

      if (route === '/api/arxiv/import') {
        var importArxivApi = requireMethod('PMSearch', 'importPaper');
        return await importArxivApi.importPaper({ arxivId: String(body.id || '') });
      }

      if (route === '/api/openalex/import') {
        var importOpenAlexApi = requireMethod('PMSearch', 'importPaper');
        return await importOpenAlexApi.importPaper({ pdfUrl: String(body.url || '') });
      }

      throw new Error('未知的接口：' + route);
    } catch (err) {
      // 模块抛的 Error（中文文案）原样往上抛，其它类型兜成 Error
      if (err && typeof err.message === 'string' && err.message) {
        throw err;
      }
      throw new Error(String(err || '静态接口调用失败'));
    }
  }

  /* ------------------------------------------------------------ 视图切换 */

  function showView(name) {
    state.view = name;
    if (ui.viewInput) {
      ui.viewInput.hidden = name !== 'input';
    }
    if (ui.viewReader) {
      ui.viewReader.hidden = name !== 'reader';
    }
    updateTranslateButton();
    window.scrollTo(0, 0);
  }

  /* ------------------------------------------------------------ 输入视图 */

  function updateCharCount() {
    if (!ui.charCount || !ui.text) {
      return;
    }
    var text = ui.text.value || '';
    var chars = text.length;
    if (!chars) {
      ui.charCount.textContent = '0 字符';
      return;
    }
    var words = text.match(/[A-Za-z][A-Za-z'\u2019-]*/g);
    var wordCount = words ? words.length : 0;
    ui.charCount.textContent = chars.toLocaleString('zh-CN') + ' 字符 · 约 ' + wordCount + ' 词';
  }

  function updateTranslateButton() {
    if (!ui.btnTranslate || !ui.text) {
      return;
    }
    var hasText = ui.text.value.trim().length > 0;
    ui.btnTranslate.disabled = !hasText || state.running;
  }

  // 切段：空行是段落分隔；段落内部的单个换行按折行处理（从 PDF 复制最常见）。
  // 超长段落再按句子切成约 1800 字符的块，避免单次请求被模型截断。
  var MAX_SEG_CHARS = 1800;

  function splitLongBlock(block) {
    if (block.length <= MAX_SEG_CHARS) {
      return [block];
    }
    var sentences = block.match(/[^.!?。！？]+[.!?。！？]+[\s"')\]]*|[^.!?。！？]+$/g) || [block];
    var parts = [];
    var current = '';
    sentences.forEach(function (sentence) {
      var s = sentence.trim();
      if (!s) {
        return;
      }
      if (current && current.length + 1 + s.length > MAX_SEG_CHARS) {
        parts.push(current);
        current = s;
      } else {
        current = current ? current + ' ' + s : s;
      }
    });
    if (current) {
      parts.push(current);
    }

    // 单句本身就超长时硬切
    var result = [];
    parts.forEach(function (part) {
      var rest = part;
      while (rest.length > MAX_SEG_CHARS * 1.5) {
        var cut = rest.lastIndexOf(' ', MAX_SEG_CHARS);
        if (cut < 200) {
          cut = MAX_SEG_CHARS;
        }
        result.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) {
        result.push(rest);
      }
    });
    return result;
  }

  function splitParagraphs(text) {
    var normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) {
      return [];
    }

    var blocks;
    if (/\n[ \t]*\n/.test(normalized)) {
      blocks = normalized
        .split(/\n[ \t]*\n+/)
        .map(function (part) {
          // 段内单个换行是 PDF 的折行，拼回一行
          return part.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
        });
    } else {
      // 完全没有空行（比如从 PDF 直接复制）：先把单换行拼平，再按长度切
      blocks = [normalized.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim()];
    }

    var out = [];
    blocks.forEach(function (block) {
      if (!block) {
        return;
      }
      splitLongBlock(block).forEach(function (piece) {
        if (piece) {
          out.push(piece);
        }
      });
    });
    return out;
  }

  /* ------------------------------------------------------------ PDF 上传 */

  function readFileAsArrayBuffer(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(new Uint8Array(reader.result));
      };
      reader.onerror = function () {
        reject(new Error('读取文件失败'));
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function bytesToBase64(bytes) {
    var chunkSize = 0x8000;
    var pieces = [];
    for (var i = 0; i < bytes.length; i += chunkSize) {
      var chunk = bytes.subarray(i, i + chunkSize);
      pieces.push(String.fromCharCode.apply(null, chunk));
    }
    return window.btoa(pieces.join(''));
  }

  function normalizePdfText(text) {
    return String(text || '')
      .replace(/\u0000/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function startPdfTicker() {
    stopPdfTicker();
    var startedAt = Date.now();
    pdfTicker = setInterval(function () {
      var seconds = Math.floor((Date.now() - startedAt) / 1000);
      setPdfStatus('正在解析 PDF…已用 ' + seconds + ' 秒（解析期间请勿关闭页面）', 'busy');
    }, 1000);
  }

  function stopPdfTicker() {
    if (pdfTicker) {
      clearInterval(pdfTicker);
      pdfTicker = null;
    }
  }

  async function handlePdfFile(file) {
    if (!file) {
      return;
    }
    if (state.isFileProtocol) {
      setPdfStatus(FILE_HINT, 'err');
      showToast('file:// 下 PDF 解析可能受限', 'err');
      return;
    }
    if (file.size > PDF_MAX_BYTES) {
      setPdfStatus('PDF 太大：' + formatBytes(file.size) + '，上限 15 MB。', 'err');
      showToast('PDF 超过 15 MB', 'err');
      return;
    }
    if (file.size > PDF_WARN_BYTES) {
      var ok = window.confirm('这个 PDF 有 ' + formatBytes(file.size) +
        '，上传解析会比较慢（可能几十秒），继续吗？');
      if (!ok) {
        if (ui.filePdf) {
          ui.filePdf.value = '';
        }
        return;
      }
    }

    if (ui.btnPdf) {
      ui.btnPdf.disabled = true;
    }
    setPdfStatus('正在读取 PDF…', 'busy');

    try {
      var bytes = await readFileAsArrayBuffer(file);
      setPdfStatus('正在解析 PDF（' + formatBytes(file.size) + '）…', 'busy');
      startPdfTicker();
      var base64 = bytesToBase64(bytes);
      var data = await staticApi('/api/pdf', {
        data: base64,
        filename: file.name || 'paper.pdf'
      });
      stopPdfTicker();

      var extracted = normalizePdfText(data.text);
      if (!extracted) {
        throw new Error('没有抽取到文本，可能是扫描版 PDF');
      }

      if (ui.text) {
        ui.text.value = extracted;
      }
      state.paperTitle = '';
      updateCharCount();
      updateTranslateButton();

      var summary = '已解析 ';
      if (typeof data.pages === 'number') {
        summary += data.pages + ' 页，';
      }
      summary += (typeof data.chars === 'number' ? data.chars : extracted.length) +
        ' 字符，已填入下方文本框。';
      setPdfStatus(summary, 'ok');
      showToast('PDF 解析完成', 'ok');
    } catch (err) {
      stopPdfTicker();
      setPdfStatus('PDF 解析失败：' + errMessage(err), 'err');
      showToast('PDF 解析失败', 'err');
    } finally {
      stopPdfTicker();
      if (ui.btnPdf) {
        ui.btnPdf.disabled = false;
      }
      if (ui.filePdf) {
        ui.filePdf.value = '';
      }
    }
  }

  /* ------------------------------------------------------------ arXiv 搜索 */

  function setSearchStatus(message, kind) {
    if (!ui.searchStatus) {
      return;
    }
    if (!message) {
      ui.searchStatus.hidden = true;
      ui.searchStatus.textContent = '';
      ui.searchStatus.className = 'status';
      return;
    }
    ui.searchStatus.textContent = message;
    ui.searchStatus.className = 'status' + (kind ? ' status-' + kind : '');
    ui.searchStatus.hidden = false;
  }

  // 只允许 http(s) 外链，避免服务端数据里混进 javascript: 之类的东西
  function safeExternalUrl(url, fallback) {
    if (/^https?:\/\//i.test(url)) {
      return url;
    }
    return fallback;
  }

  // 统一整理两个来源的搜索结果（arXiv 没有 year/citedByCount 也能兼容）
  function normalizeSearchItems(items, source) {
    if (!Array.isArray(items)) {
      return [];
    }
    var isArxiv = source !== 'openalex';
    var result = [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      var id = str(item.id);
      if (!id) {
        continue;
      }
      var authors = [];
      if (Array.isArray(item.authors)) {
        for (var j = 0; j < item.authors.length; j += 1) {
          var name = str(item.authors[j]);
          if (name) {
            authors.push(name);
          }
        }
      }

      // OpenAlex 给的是 publication_year（数字），arXiv 只有 published 日期
      var year = '';
      if (typeof item.year === 'number' && isFinite(item.year)) {
        year = String(item.year);
      } else {
        year = str(item.year) || formatYear(str(item.published));
      }

      var citedByCount = null;
      if (typeof item.citedByCount === 'number' && isFinite(item.citedByCount)) {
        citedByCount = item.citedByCount;
      }

      // arXiv 结果的 id 本身就是 arXiv ID；OpenAlex 结果可能带 arxivId
      var arxivId = str(item.arxivId) || (isArxiv ? id : '');

      result.push({
        id: id,
        source: isArxiv ? 'arxiv' : 'openalex',
        arxivId: arxivId,
        title: str(item.title) || id,
        authors: authors,
        summary: str(item.summary),
        year: year,
        published: str(item.published),
        citedByCount: citedByCount,
        absUrl: safeExternalUrl(str(item.absUrl),
          isArxiv ? 'https://arxiv.org/abs/' + id : 'https://openalex.org/' + id),
        pdfUrl: isArxiv
          ? safeExternalUrl(str(item.pdfUrl), 'https://arxiv.org/pdf/' + id)
          : safeExternalUrl(str(item.pdfUrl), '')
      });
    }
    return result;
  }

  function renderSearchSkeleton() {
    if (!ui.searchResults) {
      return;
    }
    clear(ui.searchResults);
    for (var i = 0; i < 2; i += 1) {
      var card = el('div', 'result-card result-skeleton');
      card.appendChild(skeletonBlock(['92%', '68%', '100%', '96%', '52%']));
      ui.searchResults.appendChild(card);
    }
  }

  function formatAuthors(authors) {
    if (!authors || !authors.length) {
      return '作者未知';
    }
    if (authors.length <= 3) {
      return authors.join(', ');
    }
    return authors.slice(0, 3).join(', ') + ' 等';
  }

  function formatYear(published) {
    if (!published) {
      return '';
    }
    var match = published.match(/\d{4}/);
    return match ? match[0] : '';
  }

  function formatCitations(count) {
    if (typeof count !== 'number' || !isFinite(count)) {
      return '';
    }
    return '引用 ' + count.toLocaleString('zh-CN');
  }

  function renderSearchSamples() {
    if (!ui.searchSamples) {
      return;
    }
    clear(ui.searchSamples);
    var samples = SEARCH_SAMPLES[state.search.source] || SEARCH_SAMPLES.arxiv;
    samples.forEach(function (query) {
      var chip = el('button', 'chip sample-chip', query);
      chip.type = 'button';
      chip.dataset.query = query;
      ui.searchSamples.appendChild(chip);
    });
  }

  // 来源切换后的 UI：胶囊选中态 + 搜索框 placeholder
  function applySearchSourceUi() {
    var isOpenAlex = state.search.source === 'openalex';
    if (ui.btnSourceArxiv) {
      ui.btnSourceArxiv.classList.toggle('is-active', !isOpenAlex);
      ui.btnSourceArxiv.setAttribute('aria-pressed', isOpenAlex ? 'false' : 'true');
    }
    if (ui.btnSourceOpenAlex) {
      ui.btnSourceOpenAlex.classList.toggle('is-active', isOpenAlex);
      ui.btnSourceOpenAlex.setAttribute('aria-pressed', isOpenAlex ? 'true' : 'false');
    }
    if (ui.searchInput) {
      ui.searchInput.placeholder = isOpenAlex
        ? '搜索 OpenAlex 文献：关键词 / DOI / 标题'
        : '搜索 arXiv 论文，或粘贴 ID / 链接';
    }
  }

  // 切来源：清空上一来源的结果，并给一句占位提示
  function setSearchSource(source) {
    var next = source === 'openalex' ? 'openalex' : 'arxiv';
    var changed = next !== state.search.source;
    state.search.source = next;
    writeSetting(SOURCE_KEY, next);
    applySearchSourceUi();
    renderSearchSamples();
    if (!changed) {
      return;
    }
    state.search.items = [];
    state.search.error = '';
    if (ui.searchResults) {
      clear(ui.searchResults);
    }
    setSearchStatus(next === 'openalex'
      ? '已切换到 OpenAlex：输入关键词或 DOI，卡片会附带引用数'
      : '已切换到 arXiv：输入关键词、arXiv ID 或链接');
  }

  function renderSearchResults(items) {
    if (!ui.searchResults) {
      return;
    }
    clear(ui.searchResults);

    var isOpenAlex = state.search.source === 'openalex';
    var sourceLabel = isOpenAlex ? 'OpenAlex' : 'arXiv';
    var unit = isOpenAlex ? '篇文献' : '篇论文';
    ui.searchResults.appendChild(el('p', 'results-head',
      sourceLabel + ' · ' + items.length + ' ' + unit));

    items.forEach(function (item, index) {
      var card = el('article', 'result-card');
      card.dataset.index = String(index);

      card.appendChild(el('h3', 'result-title', item.title));

      var metaParts = [formatAuthors(item.authors)];
      if (item.year) {
        metaParts.push(item.year);
      }
      var citations = formatCitations(item.citedByCount);
      if (citations) {
        metaParts.push(citations);
      }
      card.appendChild(el('p', 'result-meta', metaParts.join(' · ')));

      if (item.summary) {
        var summary = el('p', 'result-summary', item.summary);
        summary.dataset.act = 'toggle-summary';
        summary.title = '点击展开 / 收起摘要';
        card.appendChild(summary);
      }

      var actions = el('div', 'result-actions');

      // 导入分支：有 arXiv ID 就走 arXiv；否则看有没有开放 PDF
      var canImport = !!(item.arxivId || item.pdfUrl);
      var importBtn = el('button', 'btn btn-primary', '导入并翻译');
      importBtn.type = 'button';
      importBtn.dataset.act = 'import';
      if (!canImport) {
        importBtn.disabled = true;
        importBtn.title = '没有开放 PDF，点打开原文';
      }
      actions.appendChild(importBtn);

      var openLink = el('a', 'btn btn-secondary result-open', '打开原文');
      openLink.href = item.absUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      actions.appendChild(openLink);

      card.appendChild(actions);
      ui.searchResults.appendChild(card);
    });
  }

  async function searchPapers(query) {
    var q = String(query || '').trim();
    if (!q) {
      showToast(state.search.source === 'openalex'
        ? '先输入关键词或 DOI'
        : '先输入关键词、arXiv ID 或链接', 'warn');
      return;
    }
    if (state.isFileProtocol) {
      showToast(FILE_HINT, 'err');
      return;
    }
    if (state.search.loading) {
      return;
    }

    var source = state.search.source;
    var isOpenAlex = source === 'openalex';
    var sourceLabel = isOpenAlex ? 'OpenAlex' : 'arXiv';

    state.search.loading = true;
    state.search.query = q;
    state.search.error = '';
    if (ui.btnSearch) {
      ui.btnSearch.disabled = true;
    }
    setSearchStatus('正在从 ' + sourceLabel + ' 搜索…', 'busy');
    renderSearchSkeleton();

    try {
      var path = (isOpenAlex ? '/api/openalex/search' : '/api/arxiv/search') +
        '?q=' + encodeURIComponent(q) + '&limit=' + SEARCH_LIMIT;
      var data = await staticApi(path);
      var items = normalizeSearchItems(data.items, source);

      if (state.search.source !== source) {
        return; // 等结果期间用户切了来源，丢弃这次结果
      }
      state.search.items = items;

      if (!items.length) {
        clear(ui.searchResults);
        setSearchStatus(sourceLabel + ' 没找到相关文献，换个关键词，或直接在下方粘贴原文。', 'warn');
        return;
      }

      setSearchStatus('');
      renderSearchResults(items);
    } catch (err) {
      if (state.search.source !== source) {
        return;
      }
      state.search.items = [];
      state.search.error = errMessage(err);
      clear(ui.searchResults);
      setSearchStatus(sourceLabel + ' 搜索失败：' + state.search.error + '。也可以在下方直接粘贴或上传 PDF。', 'err');
    } finally {
      state.search.loading = false;
      if (ui.btnSearch) {
        ui.btnSearch.disabled = false;
      }
    }
  }

  function onSearchResultsClick(event) {
    var target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    // 摘要：3 行截断 ↔ 展开
    var summary = target.closest('[data-act="toggle-summary"]');
    if (summary) {
      summary.classList.toggle('is-open');
      return;
    }

    var importBtn = target.closest('[data-act="import"]');
    if (importBtn) {
      var card = importBtn.closest('.result-card');
      var index = card ? Number(card.dataset.index) : NaN;
      var item = Number.isFinite(index) ? state.search.items[index] : null;
      if (item) {
        importAndTranslate(item, importBtn).catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      }
    }
  }

  /* ------------------------------------------------------------ arXiv 导入 */

  function setImportBusy(button, busy) {
    if (!button) {
      return;
    }
    if (busy) {
      button.dataset.label = button.textContent;
      button.textContent = '导入中…';
      button.disabled = true;
    } else {
      button.textContent = button.dataset.label || '导入并翻译';
      button.disabled = false;
    }
  }

  // 点「导入并翻译」：拉全文 → 填 textarea → 直接开翻
  async function importAndTranslate(item, button) {
    if (!item || !item.id) {
      return;
    }
    if (state.isFileProtocol) {
      showToast(FILE_HINT, 'err');
      return;
    }
    if (state.running) {
      showToast('上一轮还在翻译中，请稍候', 'warn');
      return;
    }

    // 导入分支：arXiv 有 ID 就直接拉 arXiv；OpenAlex 走开放 PDF 地址
    var request = null;
    if (item.arxivId) {
      request = { path: '/api/arxiv/import', payload: { id: item.arxivId } };
    } else if (item.pdfUrl) {
      request = { path: '/api/openalex/import', payload: { url: item.pdfUrl } };
    }
    if (!request) {
      showToast('这篇没有开放 PDF，请点「打开原文」', 'warn');
      return;
    }

    setImportBusy(button, true);
    try {
      var data = await staticApi(request.path, request.payload);
      var text = normalizePdfText(data.text);
      if (!text) {
        throw new Error('这个 PDF 里没有抽取到文字');
      }
      if (ui.text) {
        ui.text.value = text;
      }
      updateCharCount();
      updateTranslateButton();

      var title = str(data.title) || item.title || item.id;
      state.paperTitle = title;
      showToast('已导入《' + title + '》', 'ok');

      await startTranslation();
    } catch (err) {
      showToast('导入失败：' + errMessage(err), 'err');
    } finally {
      setImportBusy(button, false);
    }
  }

  function bindSearchEvents() {
    // 来源切换（互斥）
    if (ui.btnSourceArxiv) {
      ui.btnSourceArxiv.addEventListener('click', function () {
        setSearchSource('arxiv');
      });
    }
    if (ui.btnSourceOpenAlex) {
      ui.btnSourceOpenAlex.addEventListener('click', function () {
        setSearchSource('openalex');
      });
    }

    // 回车 / 点「搜索」都走表单 submit
    if (ui.searchForm) {
      ui.searchForm.addEventListener('submit', function (event) {
        event.preventDefault();
        searchPapers(ui.searchInput ? ui.searchInput.value : '').catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      });
    }

    if (ui.searchSamples) {
      ui.searchSamples.addEventListener('click', function (event) {
        var target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        var chip = target.closest('[data-query]');
        if (!chip) {
          return;
        }
        var query = chip.dataset.query || '';
        if (ui.searchInput) {
          ui.searchInput.value = query;
        }
        searchPapers(query).catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      });
    }

    if (ui.searchResults) {
      ui.searchResults.addEventListener('click', onSearchResultsClick);
    }
  }

  /* ------------------------------------------------------------ 翻译流程 */

  // 固定并发数的任务池（同时最多 limit 个）
  async function runPool(items, limit, worker) {
    if (!items.length) {
      return;
    }
    var cursor = 0;
    var size = Math.max(1, Math.min(limit, items.length));
    var runners = [];
    for (var i = 0; i < size; i += 1) {
      runners.push((async function loop() {
        while (cursor < items.length) {
          var item = items[cursor];
          cursor += 1;
          await worker(item);
        }
      })());
    }
    await Promise.all(runners);
  }

  function normalizeTerms(terms) {
    if (!Array.isArray(terms)) {
      return [];
    }
    var result = [];
    for (var i = 0; i < terms.length; i += 1) {
      var item = terms[i];
      if (!item || typeof item !== 'object') {
        continue;
      }
      var term = str(item.term);
      if (!term) {
        continue;
      }
      result.push({
        term: term,
        zh: str(item.zh),
        brief: str(item.brief)
      });
      if (result.length >= 8) {
        break;
      }
    }
    return result;
  }

  async function translateSegment(seg) {
    if (!seg || seg.status === 'loading' || seg.status === 'done') {
      return;
    }
    seg.status = 'loading';
    seg.error = '';
    renderZh(seg);
    updateProgress();

    try {
      var data = await staticApi('/api/translate', { text: seg.en });
      var translation = str(data.translation);
      if (!translation) {
        throw new Error('翻译接口没有返回译文');
      }
      seg.zh = translation;
      seg.terms = normalizeTerms(data.terms);
      seg.status = 'done';
      renderZh(seg);
      renderTerms(seg);
    } catch (err) {
      seg.status = 'error';
      seg.error = errMessage(err);
      renderZh(seg);
    }
    updateProgress();
  }

  function retrySegment(seg) {
    if (!seg || seg.status !== 'error') {
      return;
    }
    seg.status = 'pending';
    seg.error = '';
    renderZh(seg);
    updateProgress();
    translateSegment(seg).catch(function () {
      // translateSegment 内部已处理错误，这里只是兜底
    });
  }

  function updateProgress() {
    var total = state.segments.length;
    var finished = 0;
    for (var i = 0; i < total; i += 1) {
      var status = state.segments[i].status;
      if (status === 'done' || status === 'error') {
        finished += 1;
      }
    }
    if (ui.progressText) {
      ui.progressText.textContent = finished + ' / ' + total;
      ui.progressText.setAttribute('aria-label',
        '已就绪 ' + finished + ' 段，共 ' + total + ' 段');
    }
    if (ui.progressFill) {
      var pct = total ? Math.round((finished * 100) / total) : 0;
      ui.progressFill.style.width = pct + '%';
    }
  }

  var HINT_KEY = 'paper-translator.wordHint';

  // 第一次进阅读页时提醒一次「点单词能查词」，之后不再打扰
  function showWordHintOnce() {
    if (readSetting(HINT_KEY) === '1') {
      return;
    }
    writeSetting(HINT_KEY, '1');
    setTimeout(function () {
      showToast('小提示：点英文里的任意单词，可以查它的释义', 'ok');
    }, 1200);
  }

  async function startTranslation() {
    if (state.running) {
      showToast('上一轮还在翻译中，请稍候', 'warn');
      return;
    }
    if (state.isFileProtocol) {
      if (ui.envNotice) {
        ui.envNotice.hidden = false;
      }
      showToast(FILE_HINT, 'err');
      return;
    }

    var rawText = ui.text ? ui.text.value : '';
    // 问论文要用「切段前的整段原文」，按契约上限截断
    state.paperText = String(rawText || '').slice(0, PAPER_TEXT_MAX);
    var paragraphs = splitParagraphs(rawText);
    if (!paragraphs.length) {
      showToast('请先粘贴或载入英文原文', 'warn');
      updateTranslateButton();
      return;
    }
    if (paragraphs.length > LONG_TEXT_SEGMENTS) {
      var ok = window.confirm('共 ' + paragraphs.length + ' 段，将分 ' +
        paragraphs.length + ' 次请求翻译，继续吗？');
      if (!ok) {
        return;
      }
    }

    closeDrawer();
    state.running = true;
    updateTranslateButton();

    state.segments = paragraphs.map(function (en, index) {
      return {
        index: index,
        en: en,
        zh: '',
        terms: [],
        status: 'pending',
        error: '',
        el: null
      };
    });

    // 换了论文，上一轮的问答不再适用
    state.ask.messages = [];
    state.ask.sending = false;

    buildSegmentDom();
    showView('reader');
    updateProgress();
    showWordHintOnce();

    var failed = 0;
    try {
      await runPool(state.segments, MAX_CONCURRENCY, async function (seg) {
        await translateSegment(seg);
        if (seg.status === 'error') {
          failed += 1;
        }
      });
    } catch (err) {
      showToast('翻译过程中断了：' + errMessage(err), 'err');
    } finally {
      state.running = false;
      updateTranslateButton();
    }

    if (failed > 0) {
      showToast(failed + ' 段翻译失败，可在对应段落点「重试」', 'warn');
    }
  }

  /* ------------------------------------------------------------ 段落渲染 */

  function skeletonBlock(widths) {
    var box = el('div', 'skeleton');
    for (var i = 0; i < widths.length; i += 1) {
      var line = document.createElement('i');
      line.style.width = widths[i];
      box.appendChild(line);
    }
    return box;
  }

  function buildSegmentDom() {
    if (!ui.segments) {
      return;
    }
    var frag = document.createDocumentFragment();

    state.segments.forEach(function (seg) {
      var card = el('article', 'seg');
      card.dataset.i = String(seg.index);

      var head = el('div', 'seg-head');
      var no = String(seg.index + 1);
      head.appendChild(el('span', 'seg-no', no.length < 2 ? '0' + no : no));
      card.appendChild(head);

      var enBox = el('div', 'seg-en');
      card.appendChild(enBox);

      var zhBox = el('div', 'seg-zh');
      card.appendChild(zhBox);

      var termsBox = el('div', 'seg-terms');
      card.appendChild(termsBox);

      seg.el = { card: card, en: enBox, zh: zhBox, terms: termsBox };

      renderEnglish(enBox, seg);
      renderZh(seg);

      frag.appendChild(card);
    });

    clear(ui.segments);
    ui.segments.appendChild(frag);
  }

  // 把英文切成「可点单词 span + 其他字符文本节点」，标点与空格原样保留
  function renderEnglish(box, seg) {
    clear(box);
    var text = seg.en || '';
    var wordRe = /[A-Za-z][A-Za-z'\u2019-]*/g;
    var lastIndex = 0;
    var match = wordRe.exec(text);

    while (match) {
      if (match.index > lastIndex) {
        box.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      var word = el('span', 'w', match[0]);
      word.dataset.word = match[0];
      box.appendChild(word);
      lastIndex = match.index + match[0].length;
      match = wordRe.exec(text);
    }

    if (lastIndex < text.length) {
      box.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function renderZh(seg) {
    if (!seg.el || !seg.el.zh) {
      return;
    }
    var box = seg.el.zh;
    clear(box);

    if (seg.status === 'done') {
      box.appendChild(el('p', 'seg-text', seg.zh));
      return;
    }

    if (seg.status === 'error') {
      var wrap = el('div', 'seg-error');
      wrap.appendChild(el('p', 'seg-error-msg', '这段翻译失败：' + (seg.error || '未知原因')));
      var retry = el('button', 'btn-retry', '重试');
      retry.type = 'button';
      retry.dataset.act = 'retry-seg';
      wrap.appendChild(retry);
      box.appendChild(wrap);
      return;
    }

    box.appendChild(skeletonBlock(['100%', '93%', '62%']));
  }

  function renderTerms(seg) {
    if (!seg.el || !seg.el.terms) {
      return;
    }
    var box = seg.el.terms;
    clear(box);
    (seg.terms || []).forEach(function (item) {
      var chip = el('button', 'chip');
      chip.type = 'button';
      chip.dataset.act = 'term-chip';
      chip.dataset.term = item.term;
      chip.appendChild(el('span', 'chip-term', item.term));
      if (item.zh) {
        chip.appendChild(el('span', 'chip-zh', item.zh));
      }
      if (item.brief) {
        chip.title = item.brief;
      }
      box.appendChild(chip);
    });
  }

  function segmentFromNode(node) {
    if (!node || typeof node.closest !== 'function') {
      return null;
    }
    var card = node.closest('.seg');
    if (!card) {
      return null;
    }
    var index = Number(card.dataset.i);
    if (!Number.isFinite(index)) {
      return null;
    }
    return state.segments[index] || null;
  }

  function segmentContextFromNode(node) {
    var seg = segmentFromNode(node);
    return seg ? seg.en : '';
  }

  function highlightWord(wordEl) {
    if (!ui.segments) {
      return;
    }
    var active = ui.segments.querySelector('.w.is-active');
    if (active && active !== wordEl) {
      active.classList.remove('is-active');
    }
    if (wordEl) {
      wordEl.classList.add('is-active');
    }
  }

  function onSegmentsClick(event) {
    var target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    var retryBtn = target.closest('[data-act="retry-seg"]');
    if (retryBtn) {
      retrySegment(segmentFromNode(retryBtn));
      return;
    }

    var chip = target.closest('.chip');
    if (chip && chip.dataset.term) {
      openTermDrawer(chip.dataset.term, segmentContextFromNode(chip)).catch(function (err) {
        showToast(errMessage(err), 'err');
      });
      return;
    }

    var word = target.closest('.w');
    if (word && word.dataset.word) {
      highlightWord(word);
      openTermDrawer(word.dataset.word, segmentContextFromNode(word)).catch(function (err) {
        showToast(errMessage(err), 'err');
      });
    }
  }

  /* ------------------------------------------------------------ 术语抽屉 */

  function normalizeTermData(data, fallbackTerm) {
    var related = [];
    if (Array.isArray(data.related)) {
      for (var i = 0; i < data.related.length; i += 1) {
        var item = str(data.related[i]);
        if (item && related.indexOf(item) === -1) {
          related.push(item);
        }
        if (related.length >= 6) {
          break;
        }
      }
    }
    return {
      term: str(data.term) || fallbackTerm,
      zh: str(data.zh),
      pos: str(data.pos),
      definition: str(data.definition),
      explain: str(data.explain),
      inContext: str(data.inContext),
      related: related
    };
  }

  async function fetchTerm(term, context) {
    var data = await staticApi('/api/term', {
      term: term,
      context: context || ''
    });
    return normalizeTermData(data, term);
  }

  function termSection(title, text) {
    var section = el('section', 'term-sec');
    section.appendChild(el('h4', 'term-sec-title', title));
    section.appendChild(el('p', 'term-sec-text', text));
    return section;
  }

  function renderTermLoading(term) {
    clear(ui.drawerBody);
    var wrap = el('div', 'drawer-loading');
    wrap.appendChild(skeletonBlock(['100%', '88%', '96%', '64%']));
    wrap.appendChild(el('p', 'drawer-hint', '正在查询「' + term + '」…'));
    ui.drawerBody.appendChild(wrap);
  }

  function renderTermError(term, message) {
    clear(ui.drawerBody);
    var wrap = el('div', 'drawer-error');
    wrap.appendChild(el('p', 'drawer-error-msg', '查询「' + term + '」失败：' + message));
    var retry = el('button', 'btn btn-secondary', '重试');
    retry.type = 'button';
    retry.dataset.act = 'retry-term';
    wrap.appendChild(retry);
    ui.drawerBody.appendChild(wrap);
  }

  function renderTermDetail(data) {
    clear(ui.drawerBody);
    var box = el('div', 'term-detail');

    var head = el('div', 'term-head');
    head.appendChild(el('h3', 'term-zh', data.zh || data.term));
    if (data.zh && data.term && data.zh.toLowerCase() !== data.term.toLowerCase()) {
      head.appendChild(el('p', 'term-en', data.term));
    }
    if (data.pos) {
      head.appendChild(el('p', 'term-pos', data.pos));
    }
    box.appendChild(head);

    if (data.definition) {
      box.appendChild(el('p', 'term-def', data.definition));
    }
    if (data.explain) {
      box.appendChild(termSection('详细解释', data.explain));
    }
    if (data.inContext) {
      box.appendChild(termSection('本文语境', data.inContext));
    }
    if (data.related.length) {
      var section = el('section', 'term-sec');
      section.appendChild(el('h4', 'term-sec-title', '相关术语'));
      var list = el('div', 'related-list');
      data.related.forEach(function (name) {
        var chip = el('button', 'chip chip-related', name);
        chip.type = 'button';
        chip.dataset.act = 'related';
        chip.dataset.term = name;
        list.appendChild(chip);
      });
      section.appendChild(list);
      box.appendChild(section);
    }
    if (!data.definition && !data.explain && !data.inContext) {
      box.appendChild(el('p', 'drawer-hint', '这次没有拿到更多解释内容，可以换个词再试。'));
    }

    ui.drawerBody.appendChild(box);
    ui.drawerBody.scrollTop = 0;
  }

  async function openTermDrawer(term, context) {
    var cleanTerm = str(term);
    if (!cleanTerm || !ui.drawer) {
      return;
    }
    var ctx = typeof context === 'string' ? context : '';
    var reqId = drawerReqId + 1;
    drawerReqId = reqId;

    state.drawerMode = 'term';
    state.currentTerm = { term: cleanTerm, context: ctx };
    ui.drawerTitle.textContent = cleanTerm;
    ui.drawerTitle.title = cleanTerm;
    ui.drawerSearchWrap.hidden = true;
    setDrawerBodyVisible(true);
    setAskComposerVisible(false);
    setLlmSettingsVisible(false);
    renderTermLoading(cleanTerm);
    openDrawer();

    var key = termCacheKey(cleanTerm, ctx);
    try {
      var data = null;
      var cached = termCache.get(key);

      if (cached && cached.data) {
        data = cached.data;
      } else if (cached && cached.promise) {
        data = await cached.promise;
      } else {
        var entry = { promise: null, data: null };
        entry.promise = fetchTerm(cleanTerm, ctx).then(function (result) {
          entry.data = result;
          return result;
        }, function (err) {
          // 失败不进缓存，用户点重试才会真正再发一次请求
          if (termCache.get(key) === entry) {
            termCache.delete(key);
          }
          throw err;
        });
        termCache.set(key, entry);
        data = await entry.promise;
      }

      if (reqId !== drawerReqId) {
        return; // 抽屉已经切到别的词，丢弃旧结果
      }
      renderTermDetail(data);
    } catch (err) {
      if (reqId !== drawerReqId) {
        return;
      }
      renderTermError(cleanTerm, errMessage(err));
    }
  }

  /* ------------------------------------------------------------ 术语库 */

  function collectTerms() {
    var map = new Map();
    state.segments.forEach(function (seg) {
      if (seg.status !== 'done') {
        return;
      }
      (seg.terms || []).forEach(function (item) {
        var key = item.term.toLowerCase();
        if (!map.has(key)) {
          map.set(key, {
            term: item.term,
            zh: item.zh,
            brief: item.brief,
            context: seg.en
          });
        }
      });
    });
    return Array.from(map.values());
  }

  function renderLibrary(keyword) {
    clear(ui.drawerBody);
    var raw = String(keyword || '');
    var query = raw.trim().toLowerCase();
    var all = collectTerms();

    if (!all.length) {
      clear(ui.drawerBody);
      ui.drawerBody.appendChild(el('p', 'drawer-hint', state.running
        ? '译文还在生成，每段完成后它的术语会出现在这里。'
        : '还没有术语。先翻译一段论文，这里会汇总所有专业术语。'));
      return;
    }

    var list = all;
    if (query) {
      list = all.filter(function (item) {
        var haystack = (item.term + ' ' + item.zh + ' ' + item.brief).toLowerCase();
        return haystack.indexOf(query) !== -1;
      });
    }

    if (!list.length) {
      ui.drawerBody.appendChild(el('p', 'drawer-hint',
        '没有匹配「' + raw.trim() + '」的术语。'));
      return;
    }

    var summary = '共 ' + all.length + ' 个术语';
    if (query) {
      summary += '，匹配 ' + list.length + ' 个';
    }
    ui.drawerBody.appendChild(el('p', 'drawer-hint', summary));

    list.forEach(function (item) {
      var row = el('button', 'lib-item');
      row.type = 'button';
      row.dataset.term = item.term;
      row.dataset.context = item.context || '';
      row.appendChild(el('span', 'lib-term', item.term));
      if (item.zh) {
        row.appendChild(el('span', 'lib-zh', item.zh));
      }
      if (item.brief) {
        row.appendChild(el('span', 'lib-brief', item.brief));
      }
      ui.drawerBody.appendChild(row);
    });
  }

  function openLibrary() {
    if (!ui.drawer) {
      return;
    }
    drawerReqId += 1;
    state.drawerMode = 'library';
    state.currentTerm = null;
    ui.drawerTitle.textContent = '术语库';
    ui.drawerTitle.title = '术语库';
    ui.drawerSearchWrap.hidden = false;
    setDrawerBodyVisible(true);
    setAskComposerVisible(false);
    setLlmSettingsVisible(false);
    ui.drawerSearch.value = '';
    renderLibrary('');
    openDrawer();

    // 桌面上顺手聚焦搜索框；手机上不自动聚焦，避免挡住内容
    if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
      ui.drawerSearch.focus({ preventScroll: true });
    }
  }

  /* ------------------------------------------------------------ 问论文 */

  function setAskComposerVisible(visible) {
    if (ui.askComposer) {
      ui.askComposer.hidden = !visible;
    }
    if (ui.drawerPanel) {
      if (visible) {
        ui.drawerPanel.classList.add('is-ask');
      } else {
        ui.drawerPanel.classList.remove('is-ask');
      }
    }
  }

  function updateAskComposer() {
    var hasText = ui.askInput ? ui.askInput.value.trim().length > 0 : false;
    if (ui.askSend) {
      ui.askSend.disabled = state.ask.sending || !hasText || !state.paperText;
    }
    if (ui.askInput) {
      ui.askInput.disabled = state.ask.sending;
    }
    if (ui.askHint) {
      if (state.ask.sending) {
        ui.askHint.textContent = llmHasKey() ? 'AI 回答中…' : '检索原文中…';
      } else if (!state.paperText) {
        ui.askHint.textContent = '先翻译一段论文再提问';
      } else {
        ui.askHint.textContent = llmHasKey()
          ? '用你自己的 DeepSeek Key 回答'
          : '从原文检索相关段落 · 英文关键词更准';
      }
    }
  }

  function typingDots() {
    var box = el('div', 'typing');
    box.appendChild(el('span', 'dot'));
    box.appendChild(el('span', 'dot'));
    box.appendChild(el('span', 'dot'));
    return box;
  }

  function buildAskBubble(message) {
    var isUser = message.role === 'user';
    var bubble = el('div', 'msg ' + (isUser ? 'msg-user' : 'msg-assistant'));
    bubble.appendChild(el('span', 'msg-role', isUser ? '你' : 'PaperMind'));

    var body = el('div', 'msg-body');
    if (message.pending) {
      body.appendChild(typingDots());
    } else if (message.error) {
      body.appendChild(el('p', 'msg-error', '回答失败：' + message.error));
      var retry = el('button', 'btn-retry', '重试');
      retry.type = 'button';
      retry.dataset.act = 'ask-retry';
      body.appendChild(retry);
    } else {
      body.appendChild(el('p', 'msg-text', message.content));
    }
    bubble.appendChild(body);
    return bubble;
  }

  function renderAskMessages() {
    if (!ui.drawerBody) {
      return;
    }
    clear(ui.drawerBody);

    if (!state.ask.messages.length) {
      var hasAi = llmHasKey();
      var empty = el('div', 'ask-empty');
      empty.appendChild(el('p', 'drawer-hint', hasAi
        ? '用 DeepSeek 回答（用自己的 API 额度）：只依据这篇论文的原文。'
        : '未设置 API Key：现在只能检索原文，点「AI 设置」后可用 AI 回答。'));
      var samples = hasAi
        ? ['这篇论文的主要贡献是什么？', '论文的核心方法是什么？', '实验用了哪些数据集？']
        : ['attention mechanism', 'training data', 'experiment results'];
      var chips = el('div', 'ask-samples');
      samples.forEach(function (question) {
        var chip = el('button', 'chip ask-sample', question);
        chip.type = 'button';
        chip.dataset.act = 'ask-sample';
        chip.dataset.question = question;
        chips.appendChild(chip);
      });
      // 「AI 设置」入口（第一次来的人能直接找到填 Key 的地方）
      var settingsChip = el('button', 'chip ask-sample', 'AI 设置');
      settingsChip.type = 'button';
      settingsChip.dataset.act = 'open-llm-settings';
      chips.appendChild(settingsChip);
      empty.appendChild(chips);
      ui.drawerBody.appendChild(empty);
      return;
    }

    state.ask.messages.forEach(function (message) {
      ui.drawerBody.appendChild(buildAskBubble(message));
    });
    ui.drawerBody.scrollTop = ui.drawerBody.scrollHeight;
  }

  async function sendAsk(question) {
    if (state.ask.sending) {
      return;
    }
    if (!state.paperText) {
      showToast('先翻译一段论文再提问', 'warn');
      return;
    }
    if (state.isFileProtocol) {
      showToast(FILE_HINT, 'err');
      return;
    }
    var text = String(question || '').trim();
    if (!text) {
      showToast('先输入一个问题', 'warn');
      return;
    }

    // 纯静态版是「本地检索原文」，不需要把对话历史发给模型
    state.ask.messages.push({ role: 'user', content: text });
    var placeholder = { role: 'assistant', content: '', error: '', pending: true };
    state.ask.messages.push(placeholder);
    state.ask.sending = true;
    if (ui.askInput) {
      ui.askInput.value = '';
    }
    updateAskComposer();
    renderAskMessages();

    try {
      var data = await staticApi('/api/ask', {
        question: text,
        paperText: state.paperText
      });
      placeholder.pending = false;
      placeholder.content = str(data.answer) || '这次没有拿到回答，可以点重试。';
    } catch (err) {
      placeholder.pending = false;
      placeholder.error = errMessage(err);
    } finally {
      state.ask.sending = false;
      updateAskComposer();
      renderAskMessages();
    }
  }

  function retryAsk() {
    var messages = state.ask.messages;
    if (!messages.length) {
      return;
    }
    var last = messages[messages.length - 1];
    if (!last || !last.error) {
      return;
    }
    messages.pop(); // 去掉失败的助手气泡
    var userMessage = messages[messages.length - 1];
    if (userMessage && userMessage.role === 'user') {
      messages.pop(); // 去掉上一条提问，重新发一次
    }
    sendAsk(userMessage ? userMessage.content : '').catch(function (err) {
      showToast(errMessage(err), 'err');
    });
  }

  function clearAsk() {
    if (!state.ask.messages.length) {
      showToast('还没有问答记录', 'warn');
      return;
    }
    state.ask.messages = [];
    renderAskMessages();
    updateAskComposer();
    showToast('已清空问答', 'ok');
  }

  function openAskDrawer() {
    if (!ui.drawer) {
      return;
    }
    if (!state.paperText) {
      showToast('先翻译一段论文再提问', 'warn');
      return;
    }
    drawerReqId += 1;
    state.drawerMode = 'ask';
    state.currentTerm = null;
    ui.drawerTitle.textContent = '问论文';
    ui.drawerTitle.title = '问论文';
    ui.drawerSearchWrap.hidden = true;
    setDrawerBodyVisible(true);
    setLlmSettingsVisible(false);
    setAskComposerVisible(true);
    updateAskComposer();
    renderAskMessages();
    openDrawer();
  }

  function bindAskEvents() {
    if (ui.btnAsk) {
      ui.btnAsk.addEventListener('click', openAskDrawer);
    }
    if (ui.askSend) {
      ui.askSend.addEventListener('click', function () {
        sendAsk(ui.askInput ? ui.askInput.value : '').catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      });
    }
    if (ui.askInput) {
      ui.askInput.addEventListener('input', updateAskComposer);
      ui.askInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          sendAsk(ui.askInput.value).catch(function (err) {
            showToast(errMessage(err), 'err');
          });
        }
      });
    }
    if (ui.askClear) {
      ui.askClear.addEventListener('click', clearAsk);
    }
  }

  /* ------------------------------------------------------------ AI 设置（自备 DeepSeek Key） */
  // Key 由 lib/llm.js 存进本机 localStorage，app.js 只负责界面和状态刷新。

  function getLlm() {
    var mod = window.PMLLM;
    return mod && typeof mod === 'object' ? mod : null;
  }

  function llmHasKey() {
    var llm = getLlm();
    if (!llm || typeof llm.hasKey !== 'function') {
      return false;
    }
    try {
      return !!llm.hasKey();
    } catch (err) {
      return false;
    }
  }

  function llmMaskedKey() {
    var llm = getLlm();
    if (!llm || typeof llm.maskKey !== 'function') {
      return '';
    }
    try {
      return String(llm.maskKey() || '');
    } catch (err) {
      return '';
    }
  }

  // AI 回退时把原因写进 explain 开头（维基/原文检索的结果照常显示）
  function prefixExplain(data, prefix) {
    var source = data && typeof data === 'object' ? data : {};
    var out = {};
    for (var key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        out[key] = source[key];
      }
    }
    out.explain = prefix + String(out.explain || '');
    return out;
  }

  // 首页那行小字：同时是「AI 设置」入口
  function updateHeroNote() {
    if (!ui.btnLlmSettings) {
      return;
    }
    var enabled = llmHasKey();
    if (enabled) {
      ui.btnLlmSettings.textContent = '免费翻译由 MyMemory 提供 · AI 术语/问答已启用（' +
        (llmMaskedKey() || 'sk-…') + '）· 点此修改';
      ui.btnLlmSettings.classList.add('is-enabled');
    } else {
      ui.btnLlmSettings.textContent =
        '免费翻译由 MyMemory 提供 · AI 术语/问答未启用（点此设置 DeepSeek Key）';
      ui.btnLlmSettings.classList.remove('is-enabled');
    }
  }

  function renderLlmKeyStatus() {
    if (!ui.llmKeyStatus) {
      return;
    }
    if (llmHasKey()) {
      ui.llmKeyStatus.textContent = '已设置 ' + (llmMaskedKey() || 'sk-…') +
        ' · 术语解释和论文问答会走 DeepSeek';
      ui.llmKeyStatus.className = 'status status-ok';
    } else {
      ui.llmKeyStatus.textContent = '未设置 · 术语解释走维基百科，问论文只做原文检索';
      ui.llmKeyStatus.className = 'status';
    }
    ui.llmKeyStatus.hidden = false;
  }

  function setLlmSettingsVisible(visible) {
    if (ui.llmSettings) {
      ui.llmSettings.hidden = !visible;
    }
  }

  function setDrawerBodyVisible(visible) {
    if (ui.drawerBody) {
      ui.drawerBody.hidden = !visible;
    }
  }

  function openLlmSettings() {
    if (!ui.drawer) {
      return;
    }
    drawerReqId += 1;
    state.drawerMode = 'settings';
    state.currentTerm = null;
    ui.drawerTitle.textContent = 'AI 设置';
    ui.drawerTitle.title = 'AI 设置';
    ui.drawerSearchWrap.hidden = true;
    setDrawerBodyVisible(false);
    setAskComposerVisible(false);
    setLlmSettingsVisible(true);
    if (ui.llmKeyInput) {
      ui.llmKeyInput.value = '';
      ui.llmKeyInput.placeholder = llmHasKey()
        ? '已保存一个 Key；填入新 Key 可替换'
        : 'sk-…（DeepSeek API Key）';
    }
    renderLlmKeyStatus();
    openDrawer();
  }

  function saveLlmKey() {
    var llm = getLlm();
    if (!llm || typeof llm.setKey !== 'function') {
      showToast('AI 模块没有加载（lib/llm.js），请刷新重试', 'err');
      return;
    }
    var value = ui.llmKeyInput ? ui.llmKeyInput.value : '';
    try {
      llm.setKey(value);
    } catch (err) {
      showToast(errMessage(err), 'err');
      return;
    }
    termCache.clear(); // 换了 AI 状态，之前的术语解释缓存作废
    if (ui.llmKeyInput) {
      ui.llmKeyInput.value = '';
      ui.llmKeyInput.placeholder = '已保存一个 Key；填入新 Key 可替换';
    }
    renderLlmKeyStatus();
    updateHeroNote();
    showToast('已保存，AI 术语和问答已启用', 'ok');
  }

  function clearLlmKey() {
    var llm = getLlm();
    if (!llm || typeof llm.clearKey !== 'function') {
      showToast('AI 模块没有加载（lib/llm.js），请刷新重试', 'err');
      return;
    }
    try {
      llm.clearKey();
    } catch (err) {
      showToast(errMessage(err), 'err');
      return;
    }
    termCache.clear(); // 回到免费方案，之前的 AI 术语缓存作废
    if (ui.llmKeyInput) {
      ui.llmKeyInput.value = '';
      ui.llmKeyInput.placeholder = 'sk-…（DeepSeek API Key）';
    }
    renderLlmKeyStatus();
    updateHeroNote();
    showToast('已清除 API Key，术语和问答回到免费方案', 'ok');
  }

  function bindLlmEvents() {
    if (ui.btnLlmSettings) {
      ui.btnLlmSettings.addEventListener('click', openLlmSettings);
    }
    if (ui.btnLlmSave) {
      ui.btnLlmSave.addEventListener('click', saveLlmKey);
    }
    if (ui.btnLlmClear) {
      ui.btnLlmClear.addEventListener('click', clearLlmKey);
    }
    if (ui.llmKeyInput) {
      ui.llmKeyInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveLlmKey();
        }
      });
    }
  }

  /* ------------------------------------------------------------ 抽屉开合 */

  function openDrawer() {
    if (!ui.drawer) {
      return;
    }
    if (drawerCloseTimer) {
      clearTimeout(drawerCloseTimer);
      drawerCloseTimer = null;
    }
    // 只在抽屉首次弹出时记录焦点来源；抽屉内部切换内容不要覆盖它
    if (ui.drawer.hidden) {
      lastFocus = document.activeElement;
    }
    ui.drawer.hidden = false;
    document.body.classList.add('drawer-open');

    // 两帧之后再上 is-open，保证 translateY 初始值先被浏览器采纳，过渡才生效
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        ui.drawer.classList.add('is-open');
      });
    });

    if (ui.drawerClose) {
      try {
        ui.drawerClose.focus({ preventScroll: true });
      } catch (e) {
        // 老浏览器不支持 options 参数，忽略
      }
    }
  }

  function closeDrawer() {
    drawerReqId += 1; // 让还在飞的请求结果作废
    state.drawerMode = 'none';
    state.currentTerm = null;

    if (!ui.drawer || ui.drawer.hidden) {
      return;
    }
    ui.drawer.classList.remove('is-open');
    document.body.classList.remove('drawer-open');

    if (drawerCloseTimer) {
      clearTimeout(drawerCloseTimer);
    }
    drawerCloseTimer = setTimeout(function () {
      ui.drawer.hidden = true;
      drawerCloseTimer = null;
      setAskComposerVisible(false);
      setLlmSettingsVisible(false);
      clear(ui.drawerBody);
    }, 240);

    if (lastFocus && typeof lastFocus.focus === 'function' && document.contains(lastFocus)) {
      try {
        lastFocus.focus({ preventScroll: true });
      } catch (e) {
        // 忽略
      }
    }
    lastFocus = null;
  }

  function onDrawerBodyClick(event) {
    var target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    // 「AI 设置」chip（问论文空态里）→ 打开设置抽屉
    var openSettings = target.closest('[data-act="open-llm-settings"]');
    if (openSettings) {
      openLlmSettings();
      return;
    }

    // 问论文：点示例问题 → 填进输入框；点重试 → 重发上一条
    var askSample = target.closest('[data-act="ask-sample"]');
    if (askSample && askSample.dataset.question) {
      if (ui.askInput) {
        ui.askInput.value = askSample.dataset.question;
        updateAskComposer();
        ui.askInput.focus({ preventScroll: true });
      }
      return;
    }

    var askRetry = target.closest('[data-act="ask-retry"]');
    if (askRetry) {
      retryAsk();
      return;
    }

    var retry = target.closest('[data-act="retry-term"]');
    if (retry) {
      var current = state.currentTerm;
      if (current) {
        openTermDrawer(current.term, current.context).catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      }
      return;
    }

    var related = target.closest('[data-act="related"]');
    if (related && related.dataset.term) {
      // 相关术语按「一般用法」查，不套用当前段落语境
      openTermDrawer(related.dataset.term, '').catch(function (err) {
        showToast(errMessage(err), 'err');
      });
      return;
    }

    var libItem = target.closest('.lib-item');
    if (libItem && libItem.dataset.term) {
      openTermDrawer(libItem.dataset.term, libItem.dataset.context || '').catch(function (err) {
        showToast(errMessage(err), 'err');
      });
    }
  }

  /* ------------------------------------------------------------ 字号 / 语言模式 */

  function applyFontSize() {
    var size = Math.max(FONT_MIN, Math.min(FONT_MAX, state.fontSize));
    state.fontSize = size;
    var root = document.documentElement;
    root.style.setProperty('--en-size', size + 'px');
    root.style.setProperty('--zh-size', (size + 1) + 'px');
    if (ui.fontSizeLabel) {
      ui.fontSizeLabel.textContent = String(size);
    }
    writeSetting(FONT_KEY, String(size));
  }

  function changeFontSize(delta) {
    var next = state.fontSize + delta * FONT_STEP;
    if (next < FONT_MIN || next > FONT_MAX) {
      showToast(next < FONT_MIN ? '已经是最小字号' : '已经是最大字号', 'warn');
      return;
    }
    state.fontSize = next;
    applyFontSize();
  }

  function applyLangMode() {
    document.body.dataset.lang = state.langMode;
    if (ui.btnLang) {
      var both = state.langMode === 'both';
      ui.btnLang.textContent = both ? '双语' : '仅译文';
      ui.btnLang.setAttribute('aria-pressed', both ? 'true' : 'false');
      ui.btnLang.title = both ? '当前：英文 + 中文，点击切到仅译文'
        : '当前：仅中文，点击切到双语';
    }
  }

  function toggleLangMode() {
    state.langMode = state.langMode === 'both' ? 'zh' : 'both';
    applyLangMode();
    writeSetting(LANG_KEY, state.langMode);
  }

  /* ------------------------------------------------------------ 复制 / 导出 */

  function copyTextFallback(text) {
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch (e) {
      return false;
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) {
        // 非安全上下文或权限被拒，走回退方案
      }
    }
    return copyTextFallback(text);
  }

  async function copyTranslations() {
    var parts = [];
    state.segments.forEach(function (seg) {
      if (seg.status === 'done' && seg.zh) {
        parts.push(seg.zh);
      }
    });
    if (!parts.length) {
      showToast('还没有可复制的译文', 'warn');
      return;
    }
    var ok = await copyText(parts.join('\n\n'));
    if (ok) {
      showToast('已复制 ' + parts.length + ' 段译文', 'ok');
    } else {
      showToast('复制失败，请长按选择文本手动复制', 'err');
    }
  }

  function exportMarkdown() {
    if (!state.segments.length) {
      showToast('还没有内容可以导出', 'warn');
      return;
    }
    try {
      var now = new Date();
      var lines = [];
      lines.push('# PaperMind');
      lines.push('');
      var intro = '> 导出时间：' + now.toLocaleString('zh-CN') + ' · 共 ' +
        state.segments.length + ' 段';
      if (state.paperTitle) {
        intro += ' · 来源：' + state.paperTitle;
      }
      lines.push(intro);
      lines.push('');

      state.segments.forEach(function (seg, index) {
        lines.push('## ' + (index + 1) + ' / ' + state.segments.length);
        lines.push('');
        lines.push('**原文**');
        lines.push('');
        lines.push(seg.en);
        lines.push('');
        lines.push('**译文**');
        lines.push('');
        lines.push(seg.zh || '（本段尚未翻译）');
        if (seg.terms && seg.terms.length) {
          var terms = seg.terms.map(function (item) {
            return '`' + item.term + '`' + (item.zh ? '（' + item.zh + '）' : '');
          });
          lines.push('');
          lines.push('**术语**：' + terms.join('、'));
        }
        lines.push('');
      });

      var blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'papermind-' + fileStamp(now) + '.md';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 3000);
      showToast('已导出 Markdown', 'ok');
    } catch (err) {
      showToast('导出失败：' + errMessage(err), 'err');
    }
  }

  /* ------------------------------------------------------------ 事件绑定 */

  function bindInputEvents() {
    if (ui.text) {
      ui.text.addEventListener('input', function () {
        // 手动改过原文后，就不再算「导入的某篇论文」了
        state.paperTitle = '';
        updateCharCount();
        updateTranslateButton();
      });
    }

    if (ui.btnSample) {
      ui.btnSample.addEventListener('click', function () {
        if (!ui.text) {
          return;
        }
        ui.text.value = SAMPLE_TEXT;
        state.paperTitle = '';
        updateCharCount();
        updateTranslateButton();
        showToast('已载入示例摘要', 'ok');
        ui.text.focus();
      });
    }

    if (ui.btnTranslate) {
      ui.btnTranslate.addEventListener('click', function () {
        startTranslation().catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      });
    }

    if (ui.btnPdf) {
      ui.btnPdf.addEventListener('click', function () {
        if (state.isFileProtocol) {
          setPdfStatus(FILE_HINT, 'err');
          showToast('file:// 下 PDF 解析可能受限', 'err');
          return;
        }
        if (ui.filePdf) {
          ui.filePdf.click();
        }
      });
    }

    if (ui.filePdf) {
      ui.filePdf.addEventListener('change', function () {
        var files = ui.filePdf.files;
        if (files && files[0]) {
          handlePdfFile(files[0]).catch(function (err) {
            showToast(errMessage(err), 'err');
          });
        }
      });
    }
  }

  function bindReaderEvents() {
    if (ui.btnBack) {
      ui.btnBack.addEventListener('click', function () {
        closeDrawer();
        showView('input');
      });
    }

    if (ui.btnTerms) {
      ui.btnTerms.addEventListener('click', openLibrary);
    }

    if (ui.btnLang) {
      ui.btnLang.addEventListener('click', toggleLangMode);
    }

    if (ui.btnFontDec) {
      ui.btnFontDec.addEventListener('click', function () {
        changeFontSize(-1);
      });
    }

    if (ui.btnFontInc) {
      ui.btnFontInc.addEventListener('click', function () {
        changeFontSize(1);
      });
    }

    if (ui.btnCopy) {
      ui.btnCopy.addEventListener('click', function () {
        copyTranslations().catch(function (err) {
          showToast(errMessage(err), 'err');
        });
      });
    }

    if (ui.btnExport) {
      ui.btnExport.addEventListener('click', exportMarkdown);
    }

    if (ui.segments) {
      ui.segments.addEventListener('click', onSegmentsClick);
    }
  }

  function bindDrawerEvents() {
    if (ui.drawerBackdrop) {
      ui.drawerBackdrop.addEventListener('click', closeDrawer);
    }
    if (ui.drawerClose) {
      ui.drawerClose.addEventListener('click', closeDrawer);
    }
    if (ui.drawerBody) {
      ui.drawerBody.addEventListener('click', onDrawerBodyClick);
    }
    if (ui.drawerSearch) {
      ui.drawerSearch.addEventListener('input', function () {
        renderLibrary(ui.drawerSearch.value);
      });
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && ui.drawer && !ui.drawer.hidden) {
        closeDrawer();
      }
    });
  }

  /* ------------------------------------------------------------ 初始化 */

  function restoreSettings() {
    var savedLang = readSetting(LANG_KEY);
    state.langMode = savedLang === 'zh' ? 'zh' : 'both';

    var savedFont = parseInt(readSetting(FONT_KEY) || '', 10);
    if (Number.isFinite(savedFont)) {
      state.fontSize = Math.max(FONT_MIN, Math.min(FONT_MAX, savedFont));
    }

    // 搜索来源：只有明确存过 openalex 才切，其他一律回落到 arxiv
    state.search.source = readSetting(SOURCE_KEY) === 'openalex' ? 'openalex' : 'arxiv';
  }

  function init() {
    var required = [ui.viewInput, ui.viewReader, ui.text, ui.btnTranslate,
      ui.segments, ui.drawer, ui.drawerBody, ui.toast,
      ui.searchForm, ui.searchResults, ui.searchSamples,
      ui.btnSourceArxiv, ui.btnSourceOpenAlex,
      ui.btnAsk, ui.askComposer, ui.askInput,
      ui.btnLlmSettings, ui.llmSettings, ui.llmKeyInput,
      ui.btnLlmSave, ui.btnLlmClear, ui.llmKeyStatus];
    for (var i = 0; i < required.length; i += 1) {
      if (!required[i]) {
        // 页面结构被改坏时不要静默失败
        if (window.console && window.console.error) {
          window.console.error('PaperMind：缺少必需的页面元素，初始化中止');
        }
        return;
      }
    }

    restoreSettings();
    applyLangMode();
    applyFontSize();
    applySearchSourceUi();
    renderSearchSamples();

    bindInputEvents();
    bindReaderEvents();
    bindDrawerEvents();
    bindSearchEvents();
    bindAskEvents();
    bindLlmEvents();

    updateCharCount();
    updateTranslateButton();
    updateAskComposer();
    updateHeroNote();

    if (state.isFileProtocol) {
      // 纯静态版：file:// 下仍可用，但跨域请求容易被浏览器拦，先提醒一下
      ui.envNotice.hidden = false;
    }
  }

  init();
})();
