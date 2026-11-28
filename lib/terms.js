'use strict';
/* =========================================================================
 * PaperMind · 术语与本地检索 · 经典脚本
 *
 * 挂到 window.PMTerms：
 *   extract(englishText) -> [{ term, zh: '' }]                0–6 个术语候选（纯本地）
 *   explain(term, context) -> Promise<结构化中文解释>         维基百科 + PMTranslate
 *   findRelevant(question, paperText, { limit }) -> Promise<{ answer, hits }>
 *
 * 说明：
 *   - 术语解释不调用大模型：维基百科 search → summary → PMTranslate 翻译。
 *   - 问论文 = 本地检索相关段落 + 翻译片段（answer 里注明没有调用模型）。
 *   - 错误一律 throw new Error(中文)。
 * ========================================================================= */
(function (global) {
  var WIKI_API = 'https://en.wikipedia.org/w/api.php';
  var WIKI_SUMMARY = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
  var REQUEST_TIMEOUT_MS = 20000;
  var MAX_TERMS = 6;

  var ACRONYM_STOPWORDS = [
    'THE', 'AND', 'FOR', 'WITH', 'THIS', 'THAT', 'FROM', 'ARE', 'NOT', 'BUT',
    'YOU', 'ALL', 'CAN', 'HAS', 'HAVE', 'WAS', 'WERE', 'ITS', 'OUR', 'HIS',
    'HER', 'THEM', 'THEY', 'THAN', 'THEN', 'WHEN', 'WHAT', 'WHICH', 'WHILE',
    'INTO', 'OVER', 'UNDER', 'ABOUT', 'MORE', 'MOST', 'SOME', 'SUCH', 'ONLY',
    'ALSO', 'VERY', 'JUST', 'LIKE', 'EACH', 'BOTH', 'BEEN', 'BEING', 'SHALL',
    'MAY', 'MIGHT', 'MUST', 'DOES', 'DID', 'WILL', 'WOULD', 'COULD', 'SHOULD',
  ];

  var WORD_STOPWORDS = [
    'The', 'This', 'That', 'These', 'Those', 'There', 'Their', 'They', 'Then',
    'Thus', 'Therefore', 'However', 'Although', 'Because', 'Since', 'While',
    'When', 'Where', 'Which', 'What', 'Who', 'Whose', 'We', 'Our', 'You',
    'Your', 'In', 'On', 'At', 'By', 'For', 'From', 'To', 'With', 'Without',
    'As', 'An', 'A', 'And', 'Or', 'But', 'If', 'Not', 'No', 'One', 'Two',
    'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Figure',
    'Table', 'Section', 'Equation', 'Appendix', 'Abstract', 'Introduction',
    'Conclusion', 'Results', 'Methods', 'Furthermore', 'Moreover', 'Finally',
    'First', 'Second', 'Third', 'Last', 'Also', 'Both', 'Each', 'All', 'Some',
    'Such', 'More', 'Most', 'Only', 'Very', 'Here', 'It', 'Its', 'He', 'She',
    'His', 'Her', 'We', 'Us', 'I',
  ];

  var QUERY_STOPWORDS = [
    'the', 'and', 'for', 'with', 'what', 'which', 'how', 'why', 'this', 'that',
    'these', 'those', 'are', 'was', 'were', 'does', 'did', 'from', 'into',
    'about', 'paper', 'use', 'used', 'using', 'can', 'could', 'would',
    'should', 'have', 'has', 'had', 'but', 'not', 'you', 'our', 'their',
    'there', 'then', 'than', 'they', 'them', 'also', 'more', 'most', 'some',
    'such', 'only', 'very', 'will', 'just', 'like', 'when', 'where', 'who',
    'whose', 'whether', 'is', 'it', 'of', 'to', 'in', 'on', 'at', 'as', 'be',
    'by', 'or', 'an', 'a', 'main', 'core', 'does', 'do',
  ];

  /* ------------------------------------------------------------ 基础工具 */

  function asText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function fetchWithTimeout(url, timeoutMs) {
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
        }, timeoutMs);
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

  async function fetchWikiJson(url) {
    var response;
    try {
      response = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('维基百科请求超时（20 秒），请稍后重试');
      }
      throw new Error('无法连接维基百科，请检查网络后重试');
    }
    if (!response.ok) {
      throw new Error('维基百科返回异常（HTTP ' + response.status + '），请稍后重试');
    }
    try {
      return await response.json();
    } catch (e) {
      throw new Error('维基百科返回内容无法解析，请稍后重试');
    }
  }

  function requireTranslate() {
    var module = global.PMTranslate;
    if (!module || typeof module.translateText !== 'function') {
      throw new Error('翻译模块没加载');
    }
    return module;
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

  function firstChineseSentence(text) {
    var value = asText(text);
    if (!value) return '';
    for (var i = 0; i < value.length; i += 1) {
      var ch = value.charAt(i);
      if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
        return value.slice(0, i + 1).trim();
      }
    }
    return value;
  }

  function firstEnglishSentence(text) {
    var value = asText(text).replace(/\s+/g, ' ');
    if (!value) return '';
    var match = value.match(/^[\s\S]*?[.!?](?:\s|$)/);
    var sentence = match ? match[0].trim() : value;
    if (sentence.length > 200) sentence = sentence.slice(0, 200) + '…';
    return sentence;
  }

  function looksLikeSentenceStart(text, index) {
    var i = index - 1;
    while (i >= 0) {
      var ch = text.charAt(i);
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i -= 1;
        continue;
      }
      return /[.!?:;\u3002\uff01\uff1f]/.test(ch);
    }
    return true;
  }

  /* ------------------------------------------------------------ 术语候选 extract */

  function isStopWord(word, list) {
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] === word) return true;
    }
    return false;
  }

  function extract(englishText) {
    var text = typeof englishText === 'string' ? englishText : '';
    if (!text.trim()) return [];

    var found = [];
    var seen = Object.create(null);

    function add(term) {
      if (found.length >= MAX_TERMS) return;
      var clean = String(term || '')
        .replace(/\s+/g, ' ')
        .replace(/^[\s"'“”‘’([{]+/, '')
        .replace(/[\s"'“”‘’)\]},.;:]+$/, '');
      if (!clean || clean.length < 2 || clean.length > 60) return;
      if (!/[A-Za-z]/.test(clean)) return;
      var key = clean.toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      found.push({ term: clean, zh: '' });
    }

    // 1) 缩写：2–6 个大写字母
    var acronymRe = /\b[A-Z]{2,6}\b/g;
    var match;
    while ((match = acronymRe.exec(text)) !== null) {
      var acronym = match[0];
      if (!isStopWord(acronym, ACRONYM_STOPWORDS)) add(acronym);
      if (found.length >= MAX_TERMS) break;
    }

    // 2) 连字符复合词：self-attention / state-of-the-art
    if (found.length < MAX_TERMS) {
      var hyphenRe = /\b[a-zA-Z]+(?:-[a-zA-Z]+)+\b/g;
      while ((match = hyphenRe.exec(text)) !== null) {
        add(match[0]);
        if (found.length >= MAX_TERMS) break;
      }
    }

    // 3) 非句首的首字母大写专有短语（多词优先，单词其次）
    if (found.length < MAX_TERMS) {
      var phraseRe = /\b[A-Z][a-z0-9]*(?:\s+[A-Z][a-z0-9]*)+\b/g;
      while ((match = phraseRe.exec(text)) !== null) {
        var phrase = match[0];
        var phraseStart = match.index;
        // 句首的短语只在第一个词是停用词时去掉它（"The Transformer" -> "Transformer"，
        // 但 "Attention Is All You Need" 这种整句首字母大写的标题要保留）
        if (looksLikeSentenceStart(text, phraseStart)) {
          var firstWord = phrase.split(' ')[0];
          if (isStopWord(firstWord, WORD_STOPWORDS)) {
            var spaceAt = phrase.indexOf(' ');
            if (spaceAt === -1) continue;
            phrase = phrase.slice(spaceAt + 1);
          }
        }
        if (isStopWord(phrase, WORD_STOPWORDS)) continue;
        add(phrase);
        if (found.length >= MAX_TERMS) break;
      }
    }

    if (found.length < MAX_TERMS) {
      var singleRe = /\b[A-Z][a-z]{2,}\b/g;
      while ((match = singleRe.exec(text)) !== null) {
        if (looksLikeSentenceStart(text, match.index)) continue;
        if (isStopWord(match[0], WORD_STOPWORDS)) continue;
        add(match[0]);
        if (found.length >= MAX_TERMS) break;
      }
    }

    // 4) 高频长词：≥9 字母且以 -tion/-ism/-ity/-ics 结尾
    if (found.length < MAX_TERMS) {
      var longRe = /\b[a-zA-Z]{9,}\b/g;
      while ((match = longRe.exec(text)) !== null) {
        if (!/(tion|ism|ity|ics)$/i.test(match[0])) continue;
        add(match[0]);
        if (found.length >= MAX_TERMS) break;
      }
    }

    return found;
  }

  /* ------------------------------------------------------------ 术语解释 explain */

  function notFoundResult(term) {
    return {
      term: term,
      zh: '',
      pos: '维基百科',
      definition: '',
      explain: '维基百科里没有找到「' + term + '」的独立条目，可以换个词试试。',
      inContext: '',
      related: [],
    };
  }

  /** 从维基摘要 HTML 里取 1–2 个加粗词当 related（可选） */
  function relatedFromSummary(summary, title) {
    var related = [];
    if (!summary) return related;
    var html = typeof summary.extract_html === 'string' ? summary.extract_html : '';
    if (!html) return related;
    var boldRe = /<b>([\s\S]*?)<\/b>/g;
    var match;
    while ((match = boldRe.exec(html)) !== null) {
      var word = decodeEntities(match[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
      if (!word || word.length > 40) continue;
      if (word.toLowerCase() === title.toLowerCase()) continue;
      if (related.indexOf(word) !== -1) continue;
      related.push(word);
      if (related.length >= 2) break;
    }
    return related;
  }

  async function explain(term, context) {
    var cleanTerm = asText(term);
    if (!cleanTerm) throw new Error('请先选择或输入一个术语');

    var searchUrl =
      WIKI_API +
      '?action=query&list=search&srsearch=' +
      encodeURIComponent(cleanTerm) +
      '&format=json&origin=*&srlimit=1';
    var searchData = await fetchWikiJson(searchUrl);

    var title = '';
    if (
      searchData &&
      searchData.query &&
      Array.isArray(searchData.query.search) &&
      searchData.query.search.length > 0
    ) {
      title = asText(searchData.query.search[0].title);
    }
    if (!title) return notFoundResult(cleanTerm);

    var summary = null;
    try {
      summary = await fetchWikiJson(WIKI_SUMMARY + encodeURIComponent(title));
    } catch (e) {
      summary = null; // 404 / 网络问题都按「没有条目」处理，不让抽屉白屏
    }
    var extractText =
      summary && typeof summary.extract === 'string' ? summary.extract.trim() : '';
    if (!extractText) return notFoundResult(cleanTerm);

    var contextSentence = '';
    var contextText = asText(context);
    if (contextText) contextSentence = firstEnglishSentence(contextText);

    var inContext = '来自维基百科，非模型生成';
    if (contextSentence) inContext += '；原文相关片段：' + contextSentence;

    var translator = requireTranslate();
    var zhTitle = title;
    try {
      zhTitle = await translator.translateText(title);
    } catch (e) {
      zhTitle = title; // 标题翻译失败就保留英文
    }

    var zhExtract = '';
    try {
      zhExtract = await translator.translateText(extractText);
    } catch (error) {
      // 免费翻译额度用完 / 网络问题时，至少把英文维基释义给出去，别整块失败
      var reason = error && error.message ? error.message : '翻译服务暂时不可用';
      return {
        term: cleanTerm,
        zh: zhTitle === title ? '' : zhTitle,
        pos: '维基百科释义（原文）',
        definition: '',
        explain: '（翻译失败：' + reason + '）\n\n' + extractText,
        inContext: inContext,
        related: relatedFromSummary(summary, title),
      };
    }

    return {
      term: cleanTerm,
      zh: zhTitle,
      pos: '维基百科释义',
      definition: firstChineseSentence(zhExtract),
      explain: zhExtract,
      inContext: inContext,
      related: relatedFromSummary(summary, title),
    };
  }

  /* ------------------------------------------------------------ 本地检索 findRelevant */

  function splitParagraphs(paperText) {
    var raw = String(paperText || '').split(/\n\s*\n/);
    var paragraphs = [];
    for (var i = 0; i < raw.length; i += 1) {
      var text = raw[i].replace(/\s+/g, ' ').trim();
      if (text) paragraphs.push(text);
    }
    return paragraphs;
  }

  function tokenizeQuery(question) {
    var tokens = [];
    var lower = String(question || '').toLowerCase();

    var english = lower.match(/[a-z0-9][a-z0-9-]{1,}/g);
    if (english) {
      for (var i = 0; i < english.length; i += 1) {
        var word = english[i];
        if (word.length < 2) continue;
        if (isStopWord(word, QUERY_STOPWORDS)) continue;
        if (tokens.indexOf(word) === -1) tokens.push(word);
      }
    }

    // 中文按 2-gram 切
    var runs = String(question || '').match(/[\u4e00-\u9fff]+/g);
    if (runs) {
      for (var r = 0; r < runs.length; r += 1) {
        var run = runs[r];
        if (run.length === 1) {
          if (tokens.indexOf(run) === -1) tokens.push(run);
          continue;
        }
        for (var c = 0; c + 2 <= run.length; c += 1) {
          var gram = run.slice(c, c + 2);
          if (tokens.indexOf(gram) === -1) tokens.push(gram);
        }
      }
    }

    return tokens;
  }

  function countHits(text, tokens) {
    if (!tokens.length) return 0;
    var lower = text.toLowerCase();
    var hits = 0;
    for (var i = 0; i < tokens.length; i += 1) {
      if (lower.indexOf(tokens[i]) !== -1) hits += 1;
    }
    return hits;
  }

  async function findRelevant(question, paperText, options) {
    var query = asText(question);
    if (!query) throw new Error('请先输入问题');

    var paper = typeof paperText === 'string' ? paperText : '';
    if (!paper.trim()) throw new Error('缺少论文原文，请先导入或粘贴');

    var opts = options || {};
    var limit = opts.limit ? Number(opts.limit) : 3;
    if (!(limit >= 1)) limit = 3;
    if (limit > 8) limit = 8;
    limit = Math.floor(limit);

    var paragraphs = splitParagraphs(paper);
    if (paragraphs.length === 0) {
      return { answer: '论文原文里没有找到和这个问题直接相关的段落。', hits: [] };
    }

    var tokens = tokenizeQuery(query);

    // 原文是英文：中文问题先用 PMTranslate.toEnglish 译成英文再分词（否则字面匹配一个都命中不了）
    if (/[\u4e00-\u9fff]/.test(query)) {
      try {
        var queryTranslator = requireTranslate();
        if (typeof queryTranslator.toEnglish === 'function') {
          var englishQuery = await queryTranslator.toEnglish(query);
          var englishTokens = tokenizeQuery(englishQuery);
          for (var q = 0; q < englishTokens.length; q += 1) {
            if (tokens.indexOf(englishTokens[q]) === -1) tokens.push(englishTokens[q]);
          }
        }
      } catch (error) {
        /* 翻译失败就只用中文字面词，命中不了再给空结果提示 */
      }
    }

    var scored = [];
    for (var i = 0; i < paragraphs.length; i += 1) {
      var text = paragraphs[i];
      var hits = countHits(text, tokens);
      if (hits > 0) {
        scored.push({
          index: i + 1,
          text: text,
          hits: hits,
          score: hits / Math.max(text.length, 1),
        });
      }
    }

    if (scored.length === 0) {
      return { answer: '论文原文里没有找到和这个问题直接相关的段落。', hits: [] };
    }

    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });

    var selected = scored.slice(0, limit);
    var translator = requireTranslate();
    var outputHits = [];
    var lines = [
      '在这篇论文原文里找到最相关的 ' + selected.length + ' 段（没有调用模型）：',
      '',
    ];

    for (var j = 0; j < selected.length; j += 1) {
      var hit = selected[j];
      var snippet = hit.text.slice(0, 400);
      var zh = '';
      try {
        zh = await translator.translateText(snippet);
      } catch (error) {
        zh = '（这段翻译失败：' + (error && error.message ? error.message : '未知错误') + '）';
      }
      outputHits.push({ index: hit.index, text: snippet, zh: zh });
      lines.push(j + 1 + '. 原文：' + snippet + '（第 ' + hit.index + ' 段）');
      lines.push('   中文：' + zh);
      lines.push('');
    }

    return { answer: lines.join('\n').trim(), hits: outputHits };
  }

  global.PMTerms = {
    extract: extract,
    explain: explain,
    findRelevant: findRelevant,
  };
})(typeof window !== 'undefined' ? window : this);
