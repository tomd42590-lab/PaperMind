# PaperMind · 纯静态版（GitHub Pages）

搜论文 → 一键导入 → 中文翻译 + 术语 + 原文检索问答。
**没有后端**：全部在浏览器里跑，可以直接放 GitHub Pages，打开就能用。

## 和本地版的区别

| 能力 | 本地版 | 这个静态版 |
|---|---|---|
| 翻译 | DeepSeek（要 key、质量高） | MyMemory 免费机翻（无需 key、有每日额度） |
| 术语解释 | DeepSeek 生成 | 维基百科词条 + 翻译（免费） |
| 问论文 | DeepSeek 全文问答 | 在原文里检索最相关段落（不调用模型） |
| 搜索 | arXiv Atom + OpenAlex | OpenAlex（含 arXiv 源，可切） |
| PDF | 服务端解析 | 浏览器内 pdf.js 解析 |
| 部署 | 自己的电脑/手机 | GitHub Pages，公网可访问 |

## 部署到 GitHub Pages

1. 在 GitHub 新建一个空仓库（比如 `papermind`）。
2. 在手机/电脑的终端里：

```bash
cd ~/workspace/papermind-web
git init
git add .
git commit -m "PaperMind static"
git branch -M main
git remote add origin https://github.com/<你的用户名>/<仓库名>.git
git push -u origin main
```

3. 打开仓库 → Settings → Pages → Build and deployment：
   - Source 选「Deploy from a branch」
   - Branch 选 `main`、目录选 `/ (root)`
   - 保存
4. 等一两分钟，访问 `https://<你的用户名>.github.io/<仓库名>/`

> 所有资源都用相对路径，放在 `/仓库名/` 子路径下也能正常加载。
> `.nojekyll` 已经放好，避免 GitHub 的 Jekyll 处理 vendor 里的 `.mjs` 文件。

## 本地预览

```bash
cd ~/workspace/papermind-web
python3 -m http.server 8799
```

打开 `http://127.0.0.1:8799/`。

## 用到的免费接口（都不需要 key）

- **翻译**：`api.mymemory.translated.net`（单次 ≤500 字符，会按句子切块；匿名有每日额度）
- **搜索**：`api.openalex.org`（免费，匿名有每日额度；结果缓存 5 分钟）
- **术语**：`en.wikipedia.org`（词条摘要）+ 上面的翻译
- **PDF**：`pdfjs-dist`（已放在 `vendor/`，本地加载，不走 CDN）

## 限制

- 翻译质量比 DeepSeek 差一档；免费额度用完了当天就不能再翻（会提示）。
- 问论文不是 AI 回答，是「在原文里找出最相关的几段」+ 翻译。
- 只有开放 PDF 的论文能一键导入；不能跨域下载的会提示手动下载后上传。
- GitHub Pages 在国内访问可能慢或打不开（github.io 的连通性问题）；被墙时需要代理。
- 所有请求都从访客浏览器发出，涉及第三方接口的隐私请自行评估。

## 目录

```text
papermind-web/
├── index.html
├── style.css
├── app.js            # 页面逻辑（无后端）
├── lib/
│   ├── translate.js  # MyMemory 翻译 + 缓存
│   ├── search.js     # OpenAlex 搜索 + PDF 导入
│   ├── terms.js      # 术语候选 / 维基百科解释 / 原文检索
│   └── pdf.js        # 浏览器端 PDF 文字抽取
├── vendor/           # pdfjs 浏览器构建
├── tests/            # 冒烟测试（node 跑）
└── .nojekyll
```
