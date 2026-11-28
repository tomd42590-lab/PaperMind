#!/usr/bin/env node
/**
 * 静态版 PDF 排版还原逻辑的离线测试。
 * 不需要浏览器：直接加载 lib/pdf.js，只测它暴露的纯函数 _test。
 *
 *   node tests/pdf-logic.mjs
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

// 造一个最小的 window/document，让 lib/pdf.js 能挂上去
const sandbox = {
  window: {},
  document: { baseURI: 'file://' + ROOT + '/' },
  console,
  URL,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  Uint8Array,
};
sandbox.window.document = sandbox.document;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(path.join(ROOT, 'lib/pdf.js'), 'utf8'), sandbox, { filename: 'lib/pdf.js' });

const { extractPage, buildColumnText, detectColumnSplit } = sandbox.window.PMPdf._test;

function item(str, x, y, size = 10, width = str.length * 5) {
  return { str, transform: [size, 0, 0, size, x, y], width };
}

/* ---------------------------------------------------------------- */
console.log('\n[1] 单栏：行 → 段落（行距突变处断开）');
{
  const items = [];
  const lines = [
    'The dominant sequence transduction models are based on complex',
    'recurrent or convolutional neural networks that include an',
    'encoder and a decoder. The best performing models also connect',
    '',
    'We propose a new simple network architecture based solely on',
    'attention mechanisms, dispensing with recurrence entirely.',
  ];
  let y = 700;
  for (const l of lines) {
    if (!l) { y -= 40; continue; }
    items.push(item(l, 50, y));
    y -= 14;
  }
  const viewport = { width: 612, height: 792 };
  const text = extractPage(items, viewport);
  ok('输出两段', text.split(/\n{2,}/).filter(Boolean).length === 2, JSON.stringify(text.slice(0, 40)));
  ok('段落顺序正确', text.indexOf('dominant') < text.indexOf('propose'));
}

/* ---------------------------------------------------------------- */
console.log('\n[2] 双栏：先左栏后右栏，不交错');
{
  const items = [];
  for (let i = 0; i < 8; i += 1) {
    items.push(item(`Left column line ${i} text here.`, 50, 700 - i * 14));
    items.push(item(`Right column line ${i} text here.`, 320, 700 - i * 14));
  }
  const viewport = { width: 612, height: 792 };
  const text = extractPage(items, viewport);
  const leftEnd = text.lastIndexOf('Left column line 7');
  const rightStart = text.indexOf('Right column line 0');
  ok('左栏全部在右栏之前', leftEnd !== -1 && rightStart !== -1 && leftEnd < rightStart);
  ok('右栏内部顺序正确', text.indexOf('Right column line 0') < text.indexOf('Right column line 7'));
}

/* ---------------------------------------------------------------- */
console.log('\n[3] 断词连字符合并 + 复合词保留');
{
  const items = [
    item('...convolutional neural networks are convo-', 50, 700),
    item('lutional in nature, and they use state-of-the-', 50, 686),
    item('art methods.', 50, 672),
  ];
  const text = extractPage(items, { width: 612, height: 792 });
  ok('convo- + lutional 合并', text.includes('convolutional neural'), JSON.stringify(text.slice(0, 60)));
  ok('state-of-the-art 保留连字符', text.includes('state-of-the-art'));
}

/* ---------------------------------------------------------------- */
console.log('\n[4] 页码 / arXiv 页眉被过滤');
{
  const items = [
    item('42', 300, 780),
    item('arXiv:1706.03762v5 [cs.CL] 12 Jun 2017', 50, 762),
    item('Real content line one.', 50, 700),
  ];
  const text = extractPage(items, { width: 612, height: 792 });
  ok('没有页码', !/^42$/m.test(text));
  ok('没有 arXiv 页眉', !text.includes('arXiv:1706.03762'));
  ok('保留正文', text.includes('Real content'));
}

/* ---------------------------------------------------------------- */
console.log('\n[5] 双栏判定：单栏不误判');
{
  const lines = [];
  for (let i = 0; i < 30; i += 1) lines.push({ x0: 50 + (i % 3), y: 700 - i * 14, size: 10, text: `line ${i}` });
  const split = detectColumnSplit(lines, 612);
  ok('单栏不判定为双栏', split === null, String(split));
}

/* ---------------------------------------------------------------- */
console.log('\n[6] 空输入不崩');
{
  ok('空页面返回空串', extractPage([], { width: 612, height: 792 }) === '');
  ok('空行集合返回空串', buildColumnText([]) === '');
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
