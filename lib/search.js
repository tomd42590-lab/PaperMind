'use strict';
/* =========================================================================
 * PaperMind · OpenAlex 搜索 / 导入 · 经典脚本
 *
 * 挂到 window.PMSearch：
 *   search(q, { source = 'openalex', limit = 8 }) -> Promise<{ query, items[] }>
 *   importPaper({ arxivId, pdfUrl }) -> Promise<{ text, pages, chars, title }>
 *   findById(idOrUrl) -> Promise<item | null>
 *
 * 说明：
 *   - 纯浏览器请求，OpenAlex / arXiv 的 CORS 都是 *，不需要后端。
 *   - 搜索支持：关键词、arXiv ID（1706.03762 / arXiv:1706.03762）、
 *     arxiv.org/abs|pdf 链接。ID/链接走 OpenAlex 的 DOI 条目。
 *   - 结果缓存 5 分钟（内存 Map，key = source|q|limit）。
 *   - PDF 导入用 window.PMPdf.extractPdf（lib/pdf.js 提供）。
 *   - 错误一律 throw new Error(中文)。
 * ========================================================================= */
(function (global) {
  var API_WORKS = 'https://api.openalex.org/works';
  var SELECT_FIELDS =
    'id,doi,title,publication_year,authorships,abstract_inverted_index,' +
    'cited_by_count,open_access,best_oa_location,primary_location,locations';
  var ARXIV_SOURCE_ID = 'S4306400194';
  var CACHE_TTL_MS = 5 * 60 * 1000;
  var REQUEST_TIMEOUT_MS = 20000;
  var PDF_TIMEOUT_MS = 60000; // PDF 是二进制大文件，20s 太紧，单独放宽
  var PDF_MAX_BYTES = 30 * 1024 * 1024;
  var MAX_AUTHORS = 10;

  var cache = new Map();

  /* ------------------------------------------------------------ 基础工具 */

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

  function cacheGet(key) {
    var hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL_MS) {
      cache.delete(key);
      return null;
    }
    return hit.value;
  }

  function cacheSet(key, value) {
    cache.set(key, { at: Date.now(), value: value });
  }

  function safeDecodeURIComponent(text) {
    try {
      return decodeURIComponent(text);
    } catch (e) {
      return text;
    }
  }

  /* ------------------------------------------------------------ arXiv ID 识别 */

  /** 从 arXiv ID / arXiv:1706.03762 / arxiv.org 链接里取不带版本号的 ID */
  function extractArxivId(input) {
    if (typeof input !== 'string') return '';
    var text = input.trim();
    if (!text) return '';

    var linkMatch = text.match(/arxiv\.org\/(?:abs|pdf)\/([^?#\s]+)/i);
    if (linkMatch) {
      text = safeDecodeURIComponent(linkMatch[1]);
    } else {
      text = text.replace(/^arxiv:\s*/i, '');
    }
    text = text
      .replace(/\.pdf$/i, '')
      .replace(/^abs\//i, '')
      .trim();
    text = text.replace(/v\d+$/i, '').trim();

    if (/^\d{4}\.\d{4,5}$/.test(text)) return text; // 新式
    if (/^[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7}$/i.test(text)) return text; // 旧式
    return '';
  }

  function isModernArxivId(arxivId) {
    return !!arxivId && /^\d{4}\.\d{4,5}$/.test(arxivId);
  }

  function worksByIdUrl(arxivId) {
    return (
      API_WORKS +
      '/https://doi.org/10.48550/arxiv.' +
      encodeURIComponent(arxivId) +
      '?select=' +
      SELECT_FIELDS
    );
  }

  /* ------------------------------------------------------------ OpenAlex 解析 */

  /** abstract_inverted_index（词 → 位置数组）按位置拼回摘要 */
  function rebuildAbstract(inverted) {
    if (!inverted || typeof inverted !== 'object' || Array.isArray(inverted)) return '';
    var keys = Object.keys(inverted);
    var maxPos = -1;
    var i;
    var j;
    for (i = 0; i < keys.length; i += 1) {
      var positions = inverted[keys[i]];
      if (!Array.isArray(positions)) continue;
      for (j = 0; j < positions.length; j += 1) {
        var pos = positions[j];
        if (typeof pos === 'number' && pos === Math.floor(pos) && pos > maxPos) maxPos = pos;
      }
    }
    if (maxPos < 0) return '';

    var words = new Array(maxPos + 1);
    for (i = 0; i < keys.length; i += 1) {
      var list = inverted[keys[i]];
      if (!Array.isArray(list)) continue;
      for (j = 0; j < list.length; j += 1) {
        var index = list[j];
        if (typeof index === 'number' && index >= 0 && index <= maxPos) words[index] = keys[i];
      }
    }

    var pieces = [];
    for (i = 0; i < words.length; i += 1) {
      if (words[i]) pieces.push(words[i]);
    }
    return pieces.join(' ').replace(/\s+/g, ' ').trim();
  }

  function asText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * OpenAlex 列表接口返回 { results: [...] }，单条接口（/works/<id>）直接返回 work 对象。
   * 两种形状都兼容。
   */
  function pickWork(data) {
    if (!data) return null;
    if (Array.isArray(data.results)) return data.results.length > 0 ? data.results[0] : null;
    if (data.id) return data;
    return null;
  }

  function openalexWorkId(rawId) {
    var text = asText(rawId);
    var match = text.match(/(W\d+)\s*$/i);
    return match ? match[1].toUpperCase() : '';
  }

  function looksLikePdfUrl(rawUrl) {
    var text = asText(rawUrl);
    if (!text) return false;
    var noHash = text.split('#')[0];
    var noQuery = noHash.split('?')[0];
    return /\.pdf$/i.test(noQuery) || /\/pdf\//i.test(noHash);
  }

  function findArxivIdInLocations(primary, best, locations) {
    var candidates = [];
    if (primary) candidates.push(primary);
    if (best) candidates.push(best);
    if (Array.isArray(locations)) {
      for (var i = 0; i < locations.length; i += 1) candidates.push(locations[i]);
    }
    for (var c = 0; c < candidates.length; c += 1) {
      var location = candidates[c];
      if (!location || typeof location !== 'object') continue;
      var fields = ['landing_page_url', 'pdf_url'];
      for (var f = 0; f < fields.length; f += 1) {
        var found = extractArxivId(asText(location[fields[f]]));
        if (found) return found;
      }
    }
    return '';
  }

  function parseWork(work, source) {
    if (!work || typeof work !== 'object') return null;

    var id = openalexWorkId(work.id);
    var title = asText(work.title);

    var authors = [];
    var authorships = Array.isArray(work.authorships) ? work.authorships : [];
    for (var a = 0; a < authorships.length; a += 1) {
      var authorship = authorships[a];
      var name = authorship && authorship.author ? asText(authorship.author.display_name) : '';
      if (name) authors.push(name);
      if (authors.length >= MAX_AUTHORS) break;
    }

    var summary = rebuildAbstract(work.abstract_inverted_index);

    var yearRaw = work.publication_year;
    var year = typeof yearRaw === 'number' && yearRaw === Math.floor(yearRaw) ? yearRaw : 0;
    var citedRaw = work.cited_by_count;
    var citedByCount = typeof citedRaw === 'number' && citedRaw >= 0 ? Math.floor(citedRaw) : 0;

    var best =
      work.best_oa_location && typeof work.best_oa_location === 'object'
        ? work.best_oa_location
        : null;
    var openAccess =
      work.open_access && typeof work.open_access === 'object' ? work.open_access : null;
    var primary =
      work.primary_location && typeof work.primary_location === 'object'
        ? work.primary_location
        : null;

    var pdfUrl = best ? asText(best.pdf_url) : '';
    if (!pdfUrl && openAccess) {
      var oaUrl = asText(openAccess.oa_url);
      if (looksLikePdfUrl(oaUrl)) pdfUrl = oaUrl;
    }

    var doi = asText(work.doi);
    var absUrl = primary ? asText(primary.landing_page_url) : '';
    if (!absUrl) absUrl = doi;
    if (!absUrl && id) absUrl = 'https://openalex.org/' + id;

    var arxivId = findArxivIdInLocations(primary, best, work.locations);
    if (!arxivId && doi) {
      // 有些 arXiv 条目 location 里没有 arxiv.org 链接，但 DOI 是 10.48550/arxiv.xxxx
      var doiMatch = doi.match(/10\.48550\/arxiv\.(\d{4}\.\d{4,5})/i);
      if (!doiMatch) {
        doiMatch = doi.match(/10\.48550\/arxiv\.([a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7})/i);
      }
      if (doiMatch) arxivId = doiMatch[1];
    }

    return {
      id: id,
      title: title,
      authors: authors,
      summary: summary,
      year: year,
      published: year > 0 ? year + '-01-01' : '',
      citedByCount: citedByCount,
      pdfUrl: pdfUrl,
      absUrl: absUrl,
      arxivId: arxivId,
      source: source,
    };
  }

  async function fetchJson(url, allowNotFound) {
    var response;
    try {
      response = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('OpenAlex 请求超时（20 秒），请稍后重试');
      }
      throw new Error('无法连接 OpenAlex，请检查网络后重试');
    }
    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) {
      throw new Error('OpenAlex 返回异常（HTTP ' + response.status + '），请稍后重试');
    }
    try {
      return await response.json();
    } catch (e) {
      throw new Error('OpenAlex 返回内容无法解析，请稍后重试');
    }
  }

  /* ------------------------------------------------------------ 搜索 */

  async function search(q, options) {
    var query = typeof q === 'string' ? q.trim() : '';
    if (!query) throw new Error('请输入搜索关键词或 arXiv ID');

    var opts = options || {};
    var source = opts.source === 'arxiv' ? 'arxiv' : 'openalex';
    var limit = opts.limit ? Number(opts.limit) : 8;
    if (!(limit >= 1)) limit = 8;
    if (limit > 20) limit = 20;
    limit = Math.floor(limit);

    var arxivId = extractArxivId(query);
    var modernId = isModernArxivId(arxivId);

    var cacheKey = modernId
      ? 'id|' + arxivId + '|' + source + '|' + limit
      : source + '|' + query + '|' + limit;
    var cached = cacheGet(cacheKey);
    if (cached) return cached;

    if (modernId) {
      var data = await fetchJson(worksByIdUrl(arxivId), true);
      var first = pickWork(data);
      var item = first ? parseWork(first, 'arxiv') : null;
      var idResult = { query: query, items: item ? [item] : [] };
      cacheSet(cacheKey, idResult);
      return idResult;
    }

    var url =
      API_WORKS +
      '?search=' +
      encodeURIComponent(query) +
      '&per-page=' +
      limit +
      '&select=' +
      SELECT_FIELDS;
    if (source === 'arxiv') {
      url += '&filter=locations.source.id:' + ARXIV_SOURCE_ID;
    }

    var payload = await fetchJson(url);
    var results = payload && Array.isArray(payload.results) ? payload.results : [];
    var items = [];
    for (var i = 0; i < results.length && items.length < limit; i += 1) {
      var parsed = parseWork(results[i], source);
      if (parsed) items.push(parsed);
    }

    var result = { query: query, items: items };
    cacheSet(cacheKey, result);
    return result;
  }

  /** 用 arXiv ID / 链接查单条（OpenAlex 的 W 条目），查不到返回 null */
  async function findById(idOrUrl) {
    var arxivId = extractArxivId(idOrUrl);
    if (!isModernArxivId(arxivId)) return null;

    var cacheKey = 'findById|' + arxivId;
    var cached = cacheGet(cacheKey);
    if (cached) return cached;

    var data = await fetchJson(worksByIdUrl(arxivId), true);
    var first = pickWork(data);
    var item = first ? parseWork(first, 'arxiv') : null;
    if (item) cacheSet(cacheKey, item);
    return item;
  }

  /* ------------------------------------------------------------ PDF 导入 */

  function pmPdfModule() {
    var module = global.PMPdf;
    if (!module || typeof module.extractPdf !== 'function') {
      throw new Error('PDF 解析模块没加载');
    }
    return module;
  }

  async function downloadPdf(url, isArxiv) {
    var response;
    try {
      response = await fetchWithTimeout(url, PDF_TIMEOUT_MS);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('PDF 下载超时（60 秒），请稍后重试或手动下载后上传');
      }
      if (isArxiv) {
        throw new Error('arXiv 论文下载失败，请检查网络后重试，或手动下载后上传');
      }
      throw new Error('这个 PDF 不允许网页直接下载，请手动下载后上传');
    }

    if (!response.ok) {
      if (isArxiv) {
        throw new Error(
          'arXiv 论文下载失败（HTTP ' + response.status + '），请稍后重试或手动下载后上传',
        );
      }
      throw new Error('这个 PDF 不允许网页直接下载，请手动下载后上传');
    }

    var lengthHeader = response.headers.get('content-length');
    var declared = lengthHeader ? Number(lengthHeader) : 0;
    if (declared && declared > PDF_MAX_BYTES) {
      throw new Error('这个 PDF 太大了（上限 30MB）');
    }

    var buffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (e) {
      if (isArxiv) throw new Error('arXiv 论文下载失败，请稍后重试');
      throw new Error('这个 PDF 不允许网页直接下载，请手动下载后上传');
    }

    var bytes = new Uint8Array(buffer);
    if (bytes.byteLength > PDF_MAX_BYTES) {
      throw new Error('这个 PDF 太大了（上限 30MB）');
    }
    if (bytes.byteLength === 0) {
      throw new Error('下载到的文件是空的');
    }

    // %PDF- 魔数校验，防止拿到 HTML 错误页
    var headLength = Math.min(bytes.byteLength, 1024);
    var head = '';
    for (var i = 0; i < headLength; i += 1) head += String.fromCharCode(bytes[i]);
    if (head.indexOf('%PDF-') === -1) {
      if (isArxiv) throw new Error('arXiv 返回的不是 PDF 文件，请稍后重试');
      throw new Error('这个 PDF 不允许网页直接下载，请手动下载后上传');
    }

    return bytes;
  }

  /** 在搜索缓存里找同一个 arXiv ID 的条目（用来补 title） */
  function findCachedByArxivId(arxivId) {
    var found = null;
    cache.forEach(function (entry) {
      if (found) return;
      var value = entry.value;
      var items = null;
      if (Array.isArray(value)) {
        items = value;
      } else if (value && Array.isArray(value.items)) {
        items = value.items;
      } else if (value && value.id) {
        items = [value];
      }
      if (!items) return;
      for (var i = 0; i < items.length; i += 1) {
        if (items[i] && items[i].arxivId === arxivId && items[i].title) {
          found = items[i];
          return;
        }
      }
    });
    return found;
  }

  async function importPaper(input) {
    var options = input || {};
    var arxivId = extractArxivId(
      typeof options.arxivId === 'string' ? options.arxivId : '',
    );
    var pdfUrl = typeof options.pdfUrl === 'string' ? options.pdfUrl.trim() : '';

    var module = pmPdfModule(); // PMPdf 没加载时立刻抛「PDF 解析模块没加载」

    var targetUrl = '';
    var isArxiv = false;
    if (arxivId) {
      targetUrl = 'https://arxiv.org/pdf/' + arxivId;
      isArxiv = true;
    } else if (pdfUrl) {
      targetUrl = pdfUrl;
    } else {
      throw new Error('缺少要导入的论文地址（arXiv ID 或 PDF 链接）');
    }

    var bytes = await downloadPdf(targetUrl, isArxiv);

    var parsed;
    try {
      parsed = await module.extractPdf(bytes, { maxPages: 80 });
    } catch (error) {
      // PMPdf 抛的已经是中文文案（打不开 / 没有文字），尽量原样保留
      var message = error && typeof error.message === 'string' ? error.message : '';
      if (message && /[\u4e00-\u9fff]/.test(message)) throw error;
      throw new Error('无法解析这个 PDF（可能已损坏、加密或是扫描图片版）');
    }

    var text = parsed && typeof parsed.text === 'string' ? parsed.text : '';
    if (!text.trim()) {
      throw new Error('这个 PDF 里没有抽取到文字（可能是扫描图片版）');
    }

    // title 尽力补齐：先查搜索缓存，再查 OpenAlex（失败不影响导入）
    var title = '';
    var cachedItem = findCachedByArxivId(arxivId);
    if (cachedItem && cachedItem.title) {
      title = cachedItem.title;
    } else if (isModernArxivId(arxivId)) {
      try {
        var info = await findById(arxivId);
        if (info && info.title) title = info.title;
      } catch (e) {
        title = '';
      }
    }

    var pages = parsed && typeof parsed.pages === 'number' ? parsed.pages : 0;
    var chars =
      parsed && typeof parsed.chars === 'number' ? parsed.chars : text.length;

    return { text: text, pages: pages, chars: chars, title: title };
  }

  global.PMSearch = {
    search: search,
    importPaper: importPaper,
    findById: findById,
  };
})(typeof window !== 'undefined' ? window : this);
