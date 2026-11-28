/* PaperMind 纯静态版 · DeepSeek 接口（浏览器直连，用访客自己的 Key）
 *
 * Key 只存在这台设备的 localStorage 里，不会写进代码、不会上传到别的服务器
 * （请求只发往 DeepSeek 官方接口 https://api.deepseek.com）。
 *
 * 全局暴露：window.PMLLM = {
 *   hasKey, getKey, setKey, clearKey, maskKey,
 *   chat, explainTerm, ask
 * }
 */
(function () {
  'use strict';

  var API_URL = 'https://api.deepseek.com/chat/completions';
  var MODEL = 'deepseek-chat';
  var KEY_STORAGE = 'pm_llm_key_v1';
  var REQUEST_TIMEOUT_MS = 90000;
  var ASK_MAX_PAPER_CHARS = 60000;
  var RETRY_DELAY_MS = 800;

  var TERM_SYSTEM = [
    '你是一位严谨的学术论文术语解释助手。用户会给你一个术语（可能是英文单词、短语或缩写），以及它所在的英文段落（可能为空）。',
    '请用中文给出结构化解释。只依据语言知识和上下文，不确定的地方如实说明，绝对不要编造事实、文献或数据。',
    '只输出一个 JSON 对象，不要输出任何其他文字，也不要用 Markdown 代码块。格式：',
    '{"term":"术语","zh":"中文译名","pos":"词性/领域，如 n. 深度学习术语","definition":"一句话定义（40 字内）","explain":"2 到 4 句：它在这个学科里是什么、从哪来、为什么重要","inContext":"结合所给段落说明它在这里的具体所指；段落为空就写它的一般用法","related":["相关英文术语"]}',
    'related 为 0 到 3 个英文术语。普通词也照常解释，pos 写「普通词」。'
  ].join('\n');

  var ASK_SYSTEM = [
    '你是一位严谨的论文阅读助手。用户会给你一篇论文的原文（可能因长度限制只保留开头部分）和一个问题。',
    '请严格遵守：',
    '1) 只依据用户提供的论文原文回答，不要使用原文以外的知识，不要编造公式、数据、文献或结论。',
    '2) 用中文回答；先给结论，再给依据；可以分成多段，段与段之间用换行分隔。',
    '3) 需要引用原文时，给一句简短的英文原句，并在后面标注「（第 N 段）」。段落编号按论文原文字符串从开头起、以空行分隔的段落计数，第 1 段从 1 开始。',
    '4) 原文里找不到答案时，直接回答「论文里没有提到」，不要猜测。',
    '5) 回答简洁（一般不超过 400 字），除非用户明确要求展开。'
  ].join('\n');

  /* ------------------------------------------------------------ Key 管理 */

  function safeStorage() {
    try {
      var s = window.localStorage;
      var k = '__pm_test__';
      s.setItem(k, '1');
      s.removeItem(k);
      return s;
    } catch (e) {
      return null;
    }
  }

  function getKey() {
    var s = safeStorage();
    if (!s) return '';
    try {
      return String(s.getItem(KEY_STORAGE) || '').trim();
    } catch (e) {
      return '';
    }
  }

  function hasKey() {
    return getKey().length > 0;
  }

  function setKey(key) {
    var value = String(key || '').trim();
    if (!value) throw new Error('请先填入 API Key');
    if (!/^sk-[A-Za-z0-9_-]{10,}$/.test(value)) {
      throw new Error('API Key 格式不对（DeepSeek 的 Key 以 sk- 开头，一般 30 多位）');
    }
    var s = safeStorage();
    if (!s) throw new Error('这个浏览器不允许本地存储，没法保存 Key');
    s.setItem(KEY_STORAGE, value);
    return maskKey(value);
  }

  function clearKey() {
    var s = safeStorage();
    if (!s) return;
    try {
      s.removeItem(KEY_STORAGE);
    } catch (e) {
      /* ignore */
    }
  }

  function maskKey(key) {
    var value = String(key || getKey());
    if (!value) return '';
    if (value.length <= 12) return 'sk-***';
    return value.slice(0, 6) + '…' + value.slice(-4);
  }

  /* ------------------------------------------------------------ 请求 */

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function retryable(message) {
    var err = new Error(message);
    err.retryable = true;
    return err;
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    var controller = null;
    try {
      controller = new window.AbortController();
    } catch (e) {
      controller = null;
    }
    var opts = { method: options.method, headers: options.headers, body: options.body };
    if (controller) opts.signal = controller.signal;

    return new Promise(function (resolve, reject) {
      var timer = null;
      if (controller) {
        timer = setTimeout(function () {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }, timeoutMs);
      }
      window.fetch(url, opts).then(
        function (response) {
          if (timer) clearTimeout(timer);
          resolve(response);
        },
        function (error) {
          if (timer) clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  function statusMessage(status) {
    if (status === 401 || status === 403) return 'API Key 无效，请到设置里重新填一个';
    if (status === 402) return 'DeepSeek 账户余额不足';
    if (status === 429) return '调用太频繁了，等几秒再试';
    if (status >= 500) return 'DeepSeek 服务繁忙（HTTP ' + status + '），稍后重试';
    return 'DeepSeek 返回错误（HTTP ' + status + '）';
  }

  async function callOnce(messages, options) {
    var key = getKey();
    if (!key) throw new Error('还没有设置 API Key，先在设置里填一个');

    var body = JSON.stringify({
      model: MODEL,
      messages: messages,
      temperature: options.temperature === undefined ? 0.2 : options.temperature,
      max_tokens: options.maxTokens || 2000,
      stream: false
    });

    var response;
    try {
      response = await fetchWithTimeout(
        API_URL,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + key
          },
          body: body
        },
        REQUEST_TIMEOUT_MS
      );
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new Error('请求超时（90 秒），请缩短内容或稍后重试');
      }
      throw retryable('连不上 DeepSeek 接口，请检查网络');
    }

    if (response.status === 429 || response.status >= 500) {
      try { await response.text(); } catch (e) { /* ignore */ }
      throw retryable(statusMessage(response.status));
    }
    if (!response.ok) {
      try { await response.text(); } catch (e) { /* ignore */ }
      throw new Error(statusMessage(response.status));
    }

    var data = null;
    try {
      data = await response.json();
    } catch (e) {
      data = null;
    }
    var content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
    if (typeof content !== 'string' || !content.trim()) {
      throw retryable('DeepSeek 没有返回内容，请重试');
    }
    return content;
  }

  /** 失败重试 1 次（429 / 5xx / 网络） */
  async function chat(messages, options) {
    var opts = options || {};
    try {
      return await callOnce(messages, opts);
    } catch (error) {
      if (!error || !error.retryable) throw error;
      await sleep(RETRY_DELAY_MS);
      return await callOnce(messages, opts);
    }
  }

  /* ------------------------------------------------------------ JSON 容错 */

  function stripFences(text) {
    return String(text || '').trim()
      .replace(/^```[a-zA-Z]*\s*/, '')
      .replace(/\s*```\s*$/, '')
      .trim();
  }

  function tryParseObject(text) {
    try {
      var value = JSON.parse(stripFences(text));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      return null;
    } catch (e) {
      return null;
    }
  }

  function extractJson(text) {
    var cleaned = stripFences(text);
    var direct = tryParseObject(cleaned);
    if (direct) return direct;

    var start = cleaned.indexOf('{');
    if (start === -1) return null;

    var depth = 0;
    var inString = false;
    var escaped = false;
    for (var i = start; i < cleaned.length; i += 1) {
      var ch = cleaned[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          var candidate = tryParseObject(cleaned.slice(start, i + 1));
          if (candidate) return candidate;
          break;
        }
      }
    }
    var end = cleaned.lastIndexOf('}');
    if (end > start) return tryParseObject(cleaned.slice(start, end + 1));
    return null;
  }

  function asString(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function normalizeRelated(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var word = typeof list[i] === 'string' ? list[i].trim() : asString(list[i] && list[i].term);
      if (!word) continue;
      if (out.indexOf(word) === -1) out.push(word);
      if (out.length >= 3) break;
    }
    return out;
  }

  /* ------------------------------------------------------------ 业务方法 */

  async function explainTerm(term, context) {
    var cleanTerm = asString(term);
    if (!cleanTerm) throw new Error('请提供要查询的术语');
    var ctx = typeof context === 'string' ? context : '';

    var userContent = ctx
      ? '术语：' + cleanTerm + '\n\n所在英文段落：\n' + ctx
      : '术语：' + cleanTerm + '\n\n（没有提供上下文）';

    var raw = await chat(
      [
        { role: 'system', content: TERM_SYSTEM },
        { role: 'user', content: userContent }
      ],
      { temperature: 0.2, maxTokens: 1500 }
    );

    var parsed = extractJson(raw) || {};
    var result = {
      term: asString(parsed.term) || cleanTerm,
      zh: asString(parsed.zh),
      pos: asString(parsed.pos),
      definition: asString(parsed.definition),
      explain: asString(parsed.explain),
      inContext: asString(parsed.inContext),
      related: normalizeRelated(parsed.related)
    };
    if (!result.definition && !result.explain) {
      result.explain = stripFences(raw);
    }
    return result;
  }

  async function ask(question, paperText) {
    var q = asString(question);
    if (!q) throw new Error('请先输入问题');
    var paper = typeof paperText === 'string' ? paperText : '';
    if (!paper.trim()) throw new Error('缺少论文原文，请先导入或粘贴');

    var truncated = paper.length > ASK_MAX_PAPER_CHARS;
    var text = paper.slice(0, ASK_MAX_PAPER_CHARS);
    var userContent = truncated
      ? '【论文原文】（原文较长，以下只是前 ' + ASK_MAX_PAPER_CHARS + ' 个字符）\n' + text + '\n\n【问题】\n' + q
      : '【论文原文】\n' + text + '\n\n【问题】\n' + q;

    var raw = await chat(
      [
        { role: 'system', content: ASK_SYSTEM },
        { role: 'user', content: userContent }
      ],
      { temperature: 0.2, maxTokens: 1500 }
    );
    var answer = String(raw || '').trim();
    if (!answer) throw new Error('DeepSeek 没有返回回答，请重试');
    return { answer: answer };
  }

  window.PMLLM = {
    hasKey: hasKey,
    getKey: getKey,
    setKey: setKey,
    clearKey: clearKey,
    maskKey: maskKey,
    chat: chat,
    explainTerm: explainTerm,
    ask: ask,
    _test: { extractJson: extractJson, statusMessage: statusMessage }
  };
})();
