'use strict';
/* =========================================================================
 * PaperMind · 免费翻译（MyMemory）· 经典脚本
 *
 * 挂到 window.PMTranslate：
 *   translateText(text) -> Promise<string>         英 → 中
 *   translateMany(texts, { concurrency }) -> Promise<string[]>
 *   toEnglish(text) -> Promise<string>             中 → 英（给「问论文」检索用）
 *   clearCache()
 *   provider: 'MyMemory'
 *
 * 说明：
 *   - 单次 q 上限 500 字符（超了 MyMemory 返回 403），这里按句子累加到 ≤450 字符。
 *   - 模块内部串行队列，块与块之间间隔约 250ms；单块失败重试 1 次（429/5xx/网络）。
 *   - 缓存：内存 Map + localStorage（key = pm_tr_v1:<djb2(原文)>）。
 *   - 所有错误都是中文 Error，可直接显示给用户。
 * ========================================================================= */
(function (global) {
  var PROVIDER = 'MyMemory';
  var API_URL = 'https://api.mymemory.translated.net/get';
  var MAX_CHUNK = 450; // MyMemory 单次 q 上限 500，留 50 字符余量
  var REQUEST_TIMEOUT_MS = 20000;
  var GAP_MS = 250;
  var CACHE_PREFIX = 'pm_tr_v1:';          // 英 → 中
  var TO_ENGLISH_CACHE_PREFIX = 'pm_tr_en_v1:'; // 中 → 英（问论文检索用）

  var memoryCache = new Map();
  var storage = getStorage();
  var lastRequestAt = 0;
  var queue = Promise.resolve();

  /* ------------------------------------------------------------ 基础工具 */

  function getStorage() {
    try {
      var testKey = '__pm_tr_test__';
      global.localStorage.setItem(testKey, '1');
      global.localStorage.removeItem(testKey);
      return global.localStorage;
    } catch (e) {
      return null; // 隐私模式 / 禁用 localStorage：只用内存缓存
    }
  }

  /** djb2 哈希，产出短 key */
  function djb2(text) {
    var hash = 5381;
    for (var i = 0; i < text.length; i += 1) {
      hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    }
    return hash.toString(36);
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function cacheGet(prefix, text) {
    var memoryKey = prefix + text;
    if (memoryCache.has(memoryKey)) return memoryCache.get(memoryKey);
    if (!storage) return null;
    var stored = null;
    try {
      stored = storage.getItem(prefix + djb2(text));
    } catch (e) {
      stored = null;
    }
    if (stored === null) return null;
    memoryCache.set(memoryKey, stored);
    return stored;
  }

  function cacheSet(prefix, text, translation) {
    memoryCache.set(prefix + text, translation);
    if (!storage) return;
    try {
      storage.setItem(prefix + djb2(text), translation);
    } catch (e) {
      /* localStorage 满了或不可写：降级为只用内存缓存 */
    }
  }

  function decodeEntities(text) {
    return String(text)
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&#(\d+);/g, function (match, digits) {
        var code = parseInt(digits, 10);
        return isNaN(code) ? match : String.fromCharCode(code);
      })
      .replace(/&#x([0-9a-f]+);/gi, function (match, hex) {
        var code = parseInt(hex, 16);
        return isNaN(code) ? match : String.fromCharCode(code);
      })
      .replace(/&amp;/g, '&');
  }

  /** 带 20s 超时的 fetch */
  function fetchWithTimeout(url) {
    if (typeof global.fetch !== 'function') {
      return Promise.reject(new Error('当前浏览器不支持网络请求，请换一个浏览器'));
    }
    var controller = null;
    var timer = null;
    var options = { method: 'GET' };
    try {
      controller = new global.AbortController();
      options.signal = controller.signal;
    } catch (e) {
      controller = null;
    }
    return new Promise(function (resolve, reject) {
      if (controller) {
        timer = setTimeout(function () {
          try {
            controller.abort();
          } catch (e) {
            /* ignore */
          }
        }, REQUEST_TIMEOUT_MS);
      }
      global.fetch(url, options).then(
        function (response) {
          if (timer) clearTimeout(timer);
          resolve(response);
        },
        function (error) {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /* ------------------------------------------------------------ 切块 */

  /** 按句末标点切句（不用 lookbehind，兼容老浏览器；中文句号也切） */
  function splitSentences(text) {
    var marked = text
      .replace(/([.!?])\s+/g, '$1\n')
      .replace(/([。！？])/g, '$1\n');
    var lines = marked.split('\n');
    var sentences = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (line) sentences.push(line);
    }
    return sentences;
  }

  /** 句子累加到 ≤ MAX_CHUNK；单句超长硬切 */
  function chunkText(text) {
    var sentences = splitSentences(text);
    var chunks = [];
    var current = '';

    function flush() {
      if (current) {
        chunks.push(current);
        current = '';
      }
    }

    for (var i = 0; i < sentences.length; i += 1) {
      var sentence = sentences[i];
      if (sentence.length > MAX_CHUNK) {
        flush();
        for (var start = 0; start < sentence.length; start += MAX_CHUNK) {
          chunks.push(sentence.slice(start, start + MAX_CHUNK));
        }
        continue;
      }
      if (!current) {
        current = sentence;
      } else if (current.length + 1 + sentence.length > MAX_CHUNK) {
        chunks.push(current);
        current = sentence;
      } else {
        current = current + ' ' + sentence;
      }
    }
    flush();

    var result = [];
    for (var j = 0; j < chunks.length; j += 1) {
      var chunk = chunks[j].trim();
      if (chunk) result.push(chunk);
    }
    return result;
  }

  /* ------------------------------------------------------------ 请求 */

  function retryable(message) {
    var error = new Error(message);
    error.retryable = true;
    return error;
  }

  /** 等够 250ms 再发下一个请求 */
  async function waitForGap() {
    var now = Date.now();
    var wait = GAP_MS - (now - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  /** 单次请求一个块（失败抛 Error，retryable 标记是否需要重试） */
  async function requestChunkOnce(chunk, langpair) {
    await waitForGap();
    var url =
      API_URL +
      '?q=' +
      encodeURIComponent(chunk) +
      '&langpair=' +
      encodeURIComponent(langpair);

    var response;
    try {
      response = await fetchWithTimeout(url);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw retryable('免费翻译请求超时（20 秒），请稍后重试');
      }
      throw retryable('免费翻译请求失败，请检查网络后重试');
    }

    var data = null;
    try {
      data = await response.json();
    } catch (e) {
      data = null;
    }

    var statusValue = response.status;
    if (data && data.responseStatus !== undefined && data.responseStatus !== null) {
      statusValue = Number(data.responseStatus);
    }
    var translatedText =
      data && data.responseData && data.responseData.translatedText
        ? String(data.responseData.translatedText)
        : '';

    // MyMemory 会把错误塞进 translatedText 里返回
    if (/QUERY LENGTH LIMIT/i.test(translatedText)) {
      throw new Error('免费翻译单块超长，已跳过');
    }
    if (/MYMEMORY WARNING/i.test(translatedText)) {
      if (/QUOTA/i.test(translatedText) || statusValue === 429) {
        throw retryable('免费翻译额度用完了（MyMemory 每日限额），明天再试或换个网络');
      }
      throw retryable('免费翻译暂时不可用（MyMemory 返回异常），请稍后重试');
    }

    if (statusValue === 403) {
      throw new Error('免费翻译单块超长，已跳过');
    }
    if (statusValue === 429) {
      throw retryable('免费翻译额度用完了（MyMemory 每日限额），明天再试或换个网络');
    }
    if (!response.ok || statusValue !== 200) {
      throw retryable('免费翻译接口暂时不可用（HTTP ' + response.status + '），请稍后重试');
    }
    if (!translatedText) {
      throw retryable('免费翻译没有返回内容，请稍后重试');
    }

    return decodeEntities(translatedText).trim();
  }

  /** 单块：失败重试 1 次 */
  async function requestChunk(chunk, langpair) {
    try {
      return await requestChunkOnce(chunk, langpair);
    } catch (error) {
      if (!error || !error.retryable) throw error;
      await sleep(GAP_MS);
      return await requestChunkOnce(chunk, langpair); // 第二次失败直接抛（保留中文文案）
    }
  }

  /** 串行队列：所有块排成一队，保证并发安全 + 间隔 */
  function enqueue(task) {
    var result = queue.then(function () {
      return task();
    });
    queue = result.then(
      function () {},
      function () {},
    );
    return result;
  }

  function translateChunkTask(chunk, langpair) {
    return function () {
      return requestChunk(chunk, langpair);
    };
  }

  /* ------------------------------------------------------------ 对外接口 */

  /**
   * 通用翻译：按句子切块 → 串行队列 → 缓存 → 拼回
   * @param {string} text 原文
   * @param {string} langpair 例如 'en|zh-CN' 或 'zh-CN|en'
   * @param {string} cachePrefix 缓存前缀（两个方向分开）
   * @param {string} joiner 块之间拼接符（中文用 ''，英文用 ' '）
   */
  async function translateWith(text, langpair, cachePrefix, joiner) {
    if (typeof text !== 'string') {
      throw new Error('翻译内容必须是文本');
    }
    var source = text.trim();
    if (!source) return '';

    var cached = cacheGet(cachePrefix, source);
    if (cached !== null) return cached;

    var chunks = chunkText(source);
    if (chunks.length === 0) return '';

    var pieces = [];
    for (var i = 0; i < chunks.length; i += 1) {
      var chunk = chunks[i];
      var chunkCached = cacheGet(cachePrefix, chunk);
      if (chunkCached !== null) {
        pieces.push(chunkCached);
        continue;
      }
      var translated = await enqueue(translateChunkTask(chunk, langpair));
      cacheSet(cachePrefix, chunk, translated);
      pieces.push(translated);
    }

    var result = pieces.join(joiner);
    cacheSet(cachePrefix, source, result);
    return result;
  }

  async function translateText(text) {
    return translateWith(text, 'en|zh-CN', CACHE_PREFIX, '');
  }

  /** 中 → 英（给「问论文」的本地检索用）；没有中文就原样返回，不发请求 */
  async function toEnglish(text) {
    if (typeof text !== 'string') {
      throw new Error('翻译内容必须是文本');
    }
    if (!/[\u4e00-\u9fff]/.test(text)) return text;
    return translateWith(text, 'zh-CN|en', TO_ENGLISH_CACHE_PREFIX, ' ');
  }

  async function translateMany(texts, options) {
    var list = Array.isArray(texts) ? texts : [];
    var concurrency = options && options.concurrency ? Number(options.concurrency) : 2;
    if (!(concurrency >= 1)) concurrency = 1;
    if (concurrency > 4) concurrency = 4;
    concurrency = Math.floor(concurrency);

    var results = new Array(list.length);
    var next = 0;

    async function worker() {
      while (next < list.length) {
        var index = next;
        next += 1;
        results[index] = await translateText(list[index]);
      }
    }

    var workers = [];
    for (var i = 0; i < concurrency; i += 1) workers.push(worker());
    await Promise.all(workers);
    return results;
  }

  function clearCache() {
    memoryCache.clear();
    if (!storage) return;
    try {
      var keys = [];
      for (var i = 0; i < storage.length; i += 1) {
        var key = storage.key(i);
        if (
          key &&
          (key.indexOf(CACHE_PREFIX) === 0 || key.indexOf(TO_ENGLISH_CACHE_PREFIX) === 0)
        ) {
          keys.push(key);
        }
      }
      for (var j = 0; j < keys.length; j += 1) storage.removeItem(keys[j]);
    } catch (e) {
      /* ignore */
    }
  }

  global.PMTranslate = {
    provider: PROVIDER,
    translateText: translateText,
    translateMany: translateMany,
    toEnglish: toEnglish,
    clearCache: clearCache,
  };
})(typeof window !== 'undefined' ? window : this);
