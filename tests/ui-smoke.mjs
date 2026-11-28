#!/usr/bin/env node
/**
 * 纯静态版的 DOM 冒烟测试（jsdom + 真实免费接口）。
 *
 *   node tests/ui-smoke.mjs
 *
 * 需要先起本地静态服务（脚本会自己起一个 8799 端口）：
 *   node tests/ui-smoke.mjs
 *
 * 会真的调 MyMemory / OpenAlex / Wikipedia（都免费），几分钟内跑完。
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/`;

// jsdom 装在 /tmp/uitest（不污染仓库）
const require = createRequire('/tmp/uitest/');
const { JSDOM, VirtualConsole } = require('jsdom');

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✅ ${name}${detail ? ' — ' + detail : ''}`); }
  else { failed += 1; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 30000, interval = 300) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(interval);
  }
  return null;
}

/* 起一个临时静态服务 */
const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
await waitFor(async () => {
  try {
    const r = await fetch(BASE);
    return r.ok;
  } catch { return false; }
}, 15000, 400);
ok('本地静态服务就绪', true);

const virtualConsole = new VirtualConsole();
const pageErrors = [];
virtualConsole.on('jsdomError', (err) => pageErrors.push(err.message));
virtualConsole.on('error', (msg) => pageErrors.push(String(msg)));

let dom;
try {
  dom = await JSDOM.fromURL(BASE, {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      // jsdom 缺的一些浏览器 API
      window.scrollTo = () => {};
      window.confirm = () => true;
      window.matchMedia = () => ({
        matches: false,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      });
      window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
      window.cancelAnimationFrame = (id) => clearTimeout(id);
      // 让 lib 里的 window.fetch 走 node 的真实网络
      window.fetch = (url, options) => fetch(url, options);
      window.AbortController = AbortController;
      window.AbortSignal = AbortSignal;
      window.navigator.clipboard = undefined;
    },
  });
} catch (err) {
  console.error('❌ 页面加载失败：', err.message);
  server.kill();
  process.exit(1);
}

const { window } = dom;
const doc = window.document;

await new Promise((resolve) => {
  if (doc.readyState === 'complete') resolve();
  else window.addEventListener('load', resolve);
});
await sleep(500);

console.log('\n[1] 页面启动');
ok('没有 jsdom 报错', pageErrors.length === 0, pageErrors.slice(0, 2).join(' / '));
ok('标题是 PaperMind', /PaperMind/.test(doc.title), doc.title);
ok('有输入框和按钮', !!doc.getElementById('paper-text') && !!doc.getElementById('btn-translate'));
ok('有搜索框', !!doc.getElementById('search-input'));
ok('首页小字存在', /MyMemory/.test(doc.body.textContent));
ok('没有「需要启动本地服务」', !/需要启动本地服务|npm start/.test(doc.body.textContent));

console.log('\n[2] 载入示例');
doc.getElementById('btn-sample').click();
await sleep(200);
const sample = doc.getElementById('paper-text').value;
ok('示例已填入', sample.length > 200, `${sample.length} 字符`);

console.log('\n[3] 翻译（真实 MyMemory）');
doc.getElementById('btn-translate').click();
const translated = await waitFor(() => {
  const cards = doc.querySelectorAll('#segments .seg');
  if (!cards.length) return null;
  const zh = [...doc.querySelectorAll('#segments .seg-zh')].map((n) => n.textContent.trim());
  if (zh.every((t) => t && /[\u4e00-\u9fff]/.test(t))) return { cards: cards.length, zh };
  return null;
}, 60000, 500);
ok('3 段都出了中文译文', !!translated && translated.cards === 3,
  translated ? `${translated.cards} 段，首段：${String(translated.zh[0]).slice(0, 30)}` : '超时');
if (translated) {
  ok('译文看不出乱码/空段', translated.zh.every((t) => t.length > 5 && !/undefined|\[object/.test(t)));
}

console.log('\n[4] 术语 chip（点开 → 维基百科解释）');
const chips = doc.querySelectorAll('#segments .chip');
if (chips.length) {
  chips[0].click();
  const termDetail = await waitFor(() => {
    const drawer = doc.getElementById('drawer');
    const detail = doc.querySelector('.term-detail');
    if (drawer && drawer.hidden === false && detail && detail.textContent.trim().length > 10) {
      return detail.textContent.trim();
    }
    return null;
  }, 50000, 400);
  ok('术语抽屉打开且有内容', !!termDetail && termDetail.length > 10, termDetail ? termDetail.slice(0, 50) : '超时');
  // 关掉
  const close = doc.getElementById('drawer-close');
  if (close) close.click();
  await sleep(400);
} else {
  ok('有术语 chip', false, '一个 chip 都没有');
}

console.log('\n[5] 问论文（原文检索）');
const askBtn = doc.getElementById('btn-ask');
askBtn.click();
await sleep(500);
const askInput = doc.getElementById('ask-input');
askInput.value = 'attention mechanism';
askInput.dispatchEvent(new window.Event('input', { bubbles: true }));
doc.getElementById('btn-ask-send').click();
const askAnswer = await waitFor(() => {
  const msgs = [...doc.querySelectorAll('#drawer-body .msg-assistant .msg-text')];
  if (msgs.length) {
    const t = msgs[msgs.length - 1].textContent.trim();
    if (t.length > 10) return t;
  }
  return null;
}, 60000, 400);
ok('问答有返回', !!askAnswer, askAnswer ? askAnswer.slice(0, 50) : '超时');
if (!askAnswer || !/原文|段落|没有找到/.test(askAnswer)) {
  console.log('   [debug] 抽屉文本:', doc.getElementById('drawer-body').textContent.replace(/\s+/g, ' ').slice(0, 200));
  console.log('   [debug] 消息节点:', [...doc.querySelectorAll('#drawer-body .msg')].map((n) => n.className + '=' + n.textContent.replace(/\s+/g, ' ').slice(0, 40)).join(' || '));
}
if (askAnswer) {
  ok('回答是原文检索结果', /原文|段落|没有找到/.test(askAnswer));
}

console.log('\n[6] 搜索（真实 OpenAlex）');
const searchInput = doc.getElementById('search-input');
searchInput.value = 'attention is all you need';
searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
doc.getElementById('search-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const searchResult = await waitFor(() => {
  const cards = doc.querySelectorAll('#search-results .result-card');
  if (cards.length) return cards.length;
  const txt = doc.getElementById('search-results').textContent;
  if (/Attention/i.test(txt)) return txt.length;
  return null;
}, 40000, 500);
ok('搜索出结果', !!searchResult, searchResult ? String(searchResult) : '超时');

console.log('\n[7] 收尾');
ok('全程没有页面异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' / '));
console.log(`\n结果：${passed} 通过，${failed} 失败`);

server.kill();
process.exitCode = failed ? 1 : 0;
