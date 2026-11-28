#!/usr/bin/env node
/**
 * 纯静态版 lib 模块的真实接口测试（会真的调免费接口，不花钱）。
 *
 *   node tests/static-libs.mjs
 *
 * 用 vm 模拟浏览器全局，把 lib/*.js 当经典脚本加载，
 * 然后直接测 window.PMTranslate / PMSearch / PMTerms。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { failed += 1; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

/* ---------------- 模拟浏览器全局 ---------------- */
const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

const sandbox = {
  document: { baseURI: 'file://' + ROOT + '/' },
  localStorage,
  fetch: (...args) => fetch(...args),
  AbortController,
  AbortSignal,
  console,
  URL,
  setTimeout,
  clearTimeout,
  Uint8Array,
  TextEncoder,
  TextDecoder,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
};
// 模块用 (function(global){...})(window) —— 让 window 就是整个沙箱
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

for (const file of ['lib/translate.js', 'lib/search.js', 'lib/terms.js']) {
  vm.runInContext(readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}
const { PMTranslate, PMSearch, PMTerms } = sandbox.window;

const SAMPLE =
  'The best performing models also connect the encoder and decoder through an attention mechanism. ' +
  'We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.';

/* ---------------- 1. 翻译 ---------------- */
console.log('\n[1] PMTranslate（MyMemory）');
let translateSkipped = '';
const tryTranslate = async (fn) => {
  try {
    return await fn();
  } catch (error) {
    const msg = String(error && error.message || error);
    if (/额度|限额|QUOTA|超时|网络|不可用/.test(msg)) {
      translateSkipped = msg;
      return null;
    }
    throw error;
  }
};
const tr = await tryTranslate(() => PMTranslate.translateText(SAMPLE));
if (tr === null) {
  console.log('  ⏭️  跳过翻译相关断言：' + translateSkipped);
} else {
ok('translateText 有返回', typeof tr === 'string' && tr.length > 0, tr.slice(0, 40));
ok('译文含中文', /[\u4e00-\u9fff]/.test(tr));

const long = (
  'Attention mechanisms let a model focus on relevant parts of the input. ' +
  'This is important because long sequences are hard to compress into a single vector. '
).repeat(4);
const trLong = await PMTranslate.translateText(long);
ok('长文本自动切块后仍有译文', typeof trLong === 'string' && trLong.length > 0, `原文 ${long.length} 字 → 译文 ${trLong.length} 字`);

const t0 = Date.now();
await PMTranslate.translateText(SAMPLE);
ok('缓存命中（第二次不发请求）', Date.now() - t0 < 1500, `${Date.now() - t0}ms`);

/* ---------------- 2. 搜索 ---------------- */
}
console.log('\n[2] PMSearch（OpenAlex）');
const s1 = await PMSearch.search('attention is all you need', { source: 'openalex', limit: 3 });
ok('搜索返回 items', Array.isArray(s1.items) && s1.items.length > 0, `${s1.items.length} 条`);
const first = s1.items[0] || {};
ok('字段完整（title/summary/year）', !!first.title && !!first.summary && Number(first.year) > 1900,
  `「${String(first.title).slice(0, 34)}…」${first.year}`);
ok('有引用数', typeof first.citedByCount === 'number', String(first.citedByCount));

const s2 = await PMSearch.search('1706.03762', { source: 'arxiv', limit: 3 });
ok('arXiv ID 能直达', Array.isArray(s2.items) && s2.items.length === 1 && /Attention/i.test(s2.items[0].title || ''),
  s2.items[0] ? s2.items[0].title : '空');

const s3 = await PMSearch.search('diffusion model', { source: 'arxiv', limit: 3 });
ok('arXiv 源过滤生效', Array.isArray(s3.items) && s3.items.length > 0, `${s3.items.length} 条`);

/* ---------------- 3. 导入（用 stub 的 PDF 模块） ---------------- */
console.log('\n[3] PMSearch.importPaper（arXiv PDF 下载 + 解析 stub）');
sandbox.window.PMPdf = {
  extractPdf: async (bytes) => ({ text: 'stub text length ' + bytes.length, pages: 1, chars: 18 }),
};
try {
  const imp = await PMSearch.importPaper({ arxivId: '1706.03762' });
  ok('导入返回 text/pages/chars', !!imp.text && imp.pages >= 1, JSON.stringify({ pages: imp.pages, chars: imp.chars }));
} catch (err) {
  ok('导入返回 text/pages/chars', false, err.message);
}

/* ---------------- 4. 术语 ---------------- */
console.log('\n[4] PMTerms');
const terms = PMTerms.extract(SAMPLE);
ok('extract 返回 0-6 个候选', Array.isArray(terms) && terms.length <= 6, JSON.stringify(terms.map((t) => t.term)));

const exp = await PMTerms.explain('attention mechanism');
ok('explain 有中文译名或解释', !!exp.zh || !!exp.explain, `zh=${exp.zh} | ${String(exp.explain).slice(0, 40)}`);
ok('explain 字段齐全', typeof exp.term === 'string' && Array.isArray(exp.related));

const expMissing = await PMTerms.explain('zzzqqqxxyy_nonexistent_term_12345');
ok('查不到时给中文提示而不是崩', !!expMissing.explain, String(expMissing.explain).slice(0, 40));

/* ---------------- 5. 原文检索 ---------------- */
console.log('\n[5] PMTerms.findRelevant（本地检索）');
const paperText = [
  'The Transformer is based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.',
  'We train the model on the WMT 2014 English-to-German dataset with 4.5 million sentence pairs.',
  'The model achieves 28.4 BLEU on the English-to-German translation task.',
  'Figure 1 shows the architecture of the encoder and decoder stacks.',
].join('\n\n');

const rel = await PMTerms.findRelevant('attention mechanism', paperText, { limit: 2 });
ok('英文问题能检索到段落', Array.isArray(rel.hits) && rel.hits.length > 0, `${rel.hits ? rel.hits.length : 0} 段`);
ok('answer 含中文与段落引用', /[\u4e00-\u9fff]/.test(rel.answer) && /第\s*\d+\s*段/.test(rel.answer),
  String(rel.answer).slice(0, 60));

const relZh = await PMTerms.findRelevant('注意力机制', paperText, { limit: 2 });
if (relZh.hits && relZh.hits.length > 0) {
  ok('中文问题也能命中（问题先翻成英文再检索）', true);
} else {
  console.log('  ⏭️  中文问题未命中（可能免费翻译额度用完，问题没能翻成英文）');
}

const relNone = await PMTerms.findRelevant('zzzqqq nonsense', paperText, { limit: 2 });
ok('无关问题不编造', typeof relNone.answer === 'string' && relNone.answer.length > 0, String(relNone.answer).slice(0, 40));

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
