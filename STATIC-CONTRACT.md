# PaperMind 纯静态版 · 协作契约（GitHub Pages）

目标：把现在的本地版改成**没有后端**的纯静态网站，直接放 GitHub Pages。
翻译用免费接口，术语用维基百科，问论文改成「检索原文相关段落」。全部在浏览器里跑。

## 0. 目录与归属

```text
papermind-web/
├── index.html      # 前端
├── style.css       # 前端
├── app.js          # 前端（基于 paper-translator/public/app.js 改）
├── lib/
│   ├── translate.js  # 后端队友
│   ├── search.js     # 后端队友
│   ├── terms.js      # 后端队友
│   └── pdf.js        # Lead
├── vendor/           # Lead（pdfjs 浏览器版）
├── tests/            # Lead
├── README.md         # Lead
└── .nojekyll         # Lead
```

## 1. 硬性约束

- **不用任何后端**：所有请求都是浏览器直接 fetch 公开接口。
- 脚本全部是**经典脚本**（`<script src="...">`，不是 `type="module"`），通过 `window.PMTranslate / window.PMSearch / window.PMTerms / window.PMPdf` 暴露。
- 不引 CDN、不引外部字体；模型/接口返回的文本一律 `textContent` 渲染。
- 路径用相对路径（`./lib/x.js`），GitHub Pages 在 `/仓库名/` 子路径下也能跑。
- 单个请求超时 20s，失败抛 `Error`（错误文案中文、可直接显示给用户）。
- 免费接口有额度，**必须做缓存**，避免重复请求。

## 2. 模块接口

### window.PMTranslate（lib/translate.js）

```js
{
  provider: "MyMemory",                        // 展示用
  translateText(text) -> Promise<string>,      // 英→中；自动切块、拼回
  translateMany(texts, { concurrency = 2 }) -> Promise<string[]>,  // 可选
  clearCache()
}
```

- 接口：`GET https://api.mymemory.translated.net/get?q=<encodeURIComponent(块)>&langpair=en|zh-CN`
- 单次 q 上限 **500 字符**（实测超了返回 responseStatus 403）。切块按句子（`.!?`）累加到 ≤450 字符；单句超长硬切。
- 成功：`json.responseData.translatedText`（可能含 HTML 实体，需解码 `&quot;` 等）。
- 失败：`json.responseStatus` 非 200 或 translatedText 含 "MYMEMORY WARNING"/"QUERY LENGTH LIMIT" → 抛错：
  - 403 且含 LENGTH → 「免费翻译单块超长，已跳过」
  - 429/含 QUOTA → 「免费翻译额度用完了（MyMemory 每日限额），明天再试或换个网络」
- 并发：模块内部串行队列，块之间隔约 250ms；单请求失败重试 1 次（429/5xx/网络）。
- 缓存：内存 `Map` + `localStorage`（key `pm_tr_v1:` + djb2(原文)），命中直接返回；localStorage 不可用就只用内存。

### window.PMSearch（lib/search.js）

```js
{
  search(q, { source = 'openalex', limit = 8 }) -> Promise<{ query, items: [item] }>,
  importPaper({ arxivId, pdfUrl }) -> Promise<{ text, pages, chars, title }>,
  findById(idOrUrl) -> Promise<item | null>
}
```

item 形状（与本地版一致，前端不用改）：

```js
{ id, title, authors: [], summary, year, published, citedByCount,
  pdfUrl, absUrl, arxivId, source }
```

- 搜索上游：`https://api.openalex.org/works?search=<q>&per-page=<limit>&select=id,doi,title,publication_year,authorships,abstract_inverted_index,cited_by_count,open_access,best_oa_location,primary_location,locations`
  - `source === 'arxiv'` 时追加 `&filter=locations.source.id:S4306400194`（arXiv 源，CORS 已实测 `*`）
- 输入识别：`1706.03762` / `arXiv:1706.03762` / `arxiv.org/abs|pdf/1706.03762` → 走 `https://api.openalex.org/works/https://doi.org/10.48550/arxiv.<id>?select=...`
- 解析规则同本地版：id 取 `W\d+`；authors 最多 10；`abstract_inverted_index` 按位置重建摘要；year、citedByCount；pdfUrl=best_oa_location.pdf_url 或像 PDF 的 oa_url；absUrl=landing_page_url→doi→openalex.org/W..；arxivId 从 locations 识别。
- 结果缓存 5 分钟（内存 Map，key = source|q|limit）。
- `importPaper`：
  - `arxivId` → `fetch('https://arxiv.org/pdf/' + id)`（CORS 实测 `*`），arrayBuffer → `window.PMPdf.extractPdf` → `{text, pages, chars}`；title 用 `search` 的缓存/`findById` 尽力补，补不到空串。
  - `pdfUrl` → `fetch(pdfUrl)`；被 CORS 拦/非 PDF 时抛「这个 PDF 不允许网页直接下载，请手动下载后上传」。
  - 30MB 上限。

### window.PMTerms（lib/terms.js）

```js
{
  extract(englishText) -> [{ term, zh: '' }],   // 0–6 个术语候选，纯本地启发式
  explain(term, context) -> Promise<{ term, zh, pos, definition, explain, inContext, related: [] }>,
  findRelevant(question, paperText, { limit = 3 }) -> Promise<{ answer, hits: [{ index, text, zh }] }>
}
```

- `extract`：缩写（2–6 个大写字母）、连字符复合词（`self-attention`）、非句首的首字母大写专有短语、高频长词（≥9 字母且 -tion/-ism/-ity/-ics 结尾），去重（大小写不敏感），最多 6 个。
- `explain`：
  1. `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=<term>&format=json&origin=*&srlimit=1` 取首个 title
  2. `https://en.wikipedia.org/api/rest_v1/page/summary/<encodeURIComponent(title)>` 取 extract（CORS 均实测 `*`）
  3. 用 `PMTranslate.translateText` 翻译 title 和 extract；`definition` 取 extract 第一句译文；`explain` 取整段译文；`pos` 写「维基百科释义」；`inContext` 写「来自维基百科，非模型生成」+ 若有 context 可截一句原文附上；`related` 空数组或取 summary 里加粗/首句提到的 1-2 个词（可选）
  4. 找不到条目 → `{ term, zh: '', pos: '维基百科', definition: '', explain: '维基百科里没有找到「X」的独立条目，可以换个词试试。', inContext: '', related: [] }`
- `findRelevant`：本地检索，不联网（除了翻译片段）：
  - 按空行切段；问题分词（英文单词转小写 + 中文 2-gram）；每段按「命中词数 / 段长」打分；取前 limit 段
  - `answer` 拼成中文：「在这篇论文原文里找到最相关的 N 段（没有调用模型）：\n\n1. 原文：…（第 3 段）\n   中文：…」，片段翻译用 `PMTranslate`，每段截到 400 字符
  - 没有命中 → 「论文原文里没有找到和这个问题直接相关的段落。」

### window.PMPdf（lib/pdf.js，Lead 写）

```js
{ extractPdf(uint8array, { maxPages = 80 }) -> Promise<{ text, pages, chars }>,
  extractBase64(base64String) -> Promise<{ text, pages, chars }> }
```

## 3. app.js 改造点（前端）

1. 删掉 `requestJson` 里的 fetch 后端逻辑，换成 `staticApi(path, payload)` 分发（保持所有调用点的响应形状不变）：
   - `/api/pdf` → `PMPdf.extractBase64({ data: payload.data })`
   - `/api/arxiv/search`（path 带 query）→ `PMSearch.search(q, { source:'arxiv', limit })`
   - `/api/openalex/search` → `PMSearch.search(q, { source:'openalex', limit })`
   - `/api/arxiv/import` `{id}` → `PMSearch.importPaper({ arxivId: id })`
   - `/api/openalex/import` `{url}` → `PMSearch.importPaper({ pdfUrl: url })`
   - `/api/translate` `{text}` → `{ translation: await PMTranslate.translateText(text), terms: PMTerms.extract(text) }`
   - `/api/term` `{term, context}` → `PMTerms.explain(term, context)`
   - `/api/ask` `{question, paperText}` → `PMTerms.findRelevant(question, paperText)`
2. 删掉「需要启动本地服务 / npm start」相关文案与 `SERVICE_HINT`，改成「纯静态版，无需服务」；`isFileProtocol` 分支保留但提示改为「用 file:// 打开时部分接口可能被浏览器限制，建议用 http(s) 打开」。
3. 首页副标题下加一行小字：「免费翻译由 MyMemory 提供 · 术语来自维基百科 · 无需服务器」。
4. 「问论文」抽屉：发送状态文案改「检索原文中…」；空态示例问题改成适合检索的（如「论文的核心方法是什么？」「用了哪些数据集？」）。
5. 保留所有 id、深色模式、导出、复制、字号、术语库、点词查词、来源切换。

## 4. index.html 脚本顺序

```html
<script src="lib/translate.js"></script>
<script src="lib/search.js"></script>
<script src="lib/terms.js"></script>
<script src="lib/pdf.js"></script>
<script src="app.js"></script>
```

`app.js` 末尾的 `init()` 在两帧后仍正常执行；PDF 模块用动态 `import('./vendor/pdf.mjs')` 懒加载，不影响启动。

## 5. 验收

- 无后端也能打开页面；搜索（OpenAlex / arXiv）、导入 arXiv PDF、上传 PDF、翻译、术语、问论文、复制、导出都能用。
- `node --check` 通过；HTML 45 个 id 与 app.js 一一对应。
- 网络错误、额度用完、CORS 失败都有中文提示，不白屏。
