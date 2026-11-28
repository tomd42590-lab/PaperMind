#!/usr/bin/env node
/**
 * 静态版 DeepSeek 模块测试（真实调用，会花几分钱）。
 *
 *   DEEPSEEK_API_KEY=sk-... node tests/llm-test.mjs
 *
 * 没有环境变量时，尝试从本机 DSH 凭据读取（只在你这台设备上）。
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

function loadKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  try {
    const text = readFileSync(path.join(process.env.HOME || '/root', '.dsh/.credentials.yaml'), 'utf8');
    const m = text.match(/^\s+DEEPSEEK_API_KEY:\s*(\S+)/m);
    return m ? m[1].trim() : '';
  } catch (e) {
    return '';
  }
}

const KEY = loadKey();
if (!KEY) {
  console.log('⏭️  没有找到 DEEPSEEK_API_KEY，跳过（设置环境变量后重跑）');
  process.exit(0);
}

const store = new Map();
const sandbox = {
  document: { baseURI: 'file://' + ROOT + '/' },
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  },
  fetch: (...args) => fetch(...args),
  AbortController,
  AbortSignal,
  console,
  URL,
  setTimeout,
  clearTimeout,
};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(path.join(ROOT, 'lib/llm.js'), 'utf8'), sandbox, { filename: 'lib/llm.js' });
const { PMLLM } = sandbox.window;

console.log('\n[1] Key 管理');
ok('初始没有 Key', PMLLM.hasKey() === false);
let badRejected = false;
try { PMLLM.setKey('not-a-key'); } catch (e) { badRejected = true; }
ok('非法格式被拒', badRejected);
PMLLM.setKey(KEY);
ok('保存后 hasKey', PMLLM.hasKey() === true);
ok('maskKey 不暴露完整 Key', /…/.test(PMLLM.maskKey()) && PMLLM.maskKey().length < KEY.length,
  PMLLM.maskKey());

console.log('\n[2] 术语解释（DeepSeek）');
const exp = await PMLLM.explainTerm(
  'attention mechanism',
  'The best performing models also connect the encoder and decoder through an attention mechanism.'
);
ok('有中文译名', !!exp.zh, exp.zh);
ok('有定义或详细解释', !!exp.definition || !!exp.explain, String(exp.definition || exp.explain).slice(0, 50));
ok('有本文语境', !!exp.inContext, String(exp.inContext).slice(0, 40));
ok('related 是数组', Array.isArray(exp.related), JSON.stringify(exp.related));

console.log('\n[3] 论文问答（DeepSeek）');
const paperText = [
  'The Transformer is a network architecture based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.',
  'It achieves 28.4 BLEU on the WMT 2014 English-to-German translation task, improving over the previous best results by over 2 BLEU.',
  'The model uses multi-head attention and positional encodings to represent the order of tokens.',
].join('\n\n');
const ans = await PMLLM.ask('这篇论文提出的模型在英德翻译任务上达到多少 BLEU？', paperText);
ok('问答有回答', !!ans.answer, String(ans.answer).replace(/\s+/g, ' ').slice(0, 80));
ok('答对了 28.4', ans.answer.includes('28.4'));
ok('问答是中文', /[\u4e00-\u9fff]/.test(ans.answer));

console.log('\n[4] 清空 Key 后拒绝调用');
PMLLM.clearKey();
ok('clearKey 生效', PMLLM.hasKey() === false);
let blocked = false;
try { await PMLLM.ask('随便问', paperText); } catch (e) { blocked = /Key/.test(e.message); }
ok('没 Key 时给中文提示', blocked);

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exitCode = failed ? 1 : 0;
