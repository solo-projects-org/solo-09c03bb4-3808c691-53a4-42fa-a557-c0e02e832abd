'use strict';
/* 引擎单元测试：node test/engine.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  IopubParser, ReplayEngine, newState, applyMsg, signature
} = require('../web/engine.js');

let passed = 0;
function ok(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

/* ---------- 构造测试数据 ---------- */
function msg(type, execId, content) {
  return {
    header: { msg_id: 'm-' + Math.random().toString(36).slice(2), msg_type: type },
    parent_header: execId ? { msg_id: execId } : {},
    metadata: {},
    content: content || {}
  };
}
const disp = (exec, text, displayId) =>
  msg('display_data', exec, Object.assign(
    { data: { 'text/plain': text, 'image/png': 'iVBOR...' }, metadata: {} },
    displayId ? { transient: { display_id: displayId } } : {}));
const upd = (exec, displayId, text) =>
  msg('update_display_data', exec, { data: { 'text/plain': text }, transient: { display_id: displayId } });
const clr = (exec, wait) => msg('clear_output', exec, wait ? { wait: true } : {});
const stream = (exec, text) => msg('stream', exec, { name: 'stdout', text });

const sample = [
  stream('exec-A', 'start\n'),                 // #1 只占序号
  disp('exec-A', 'loss=0.9'),                  // #2
  disp('exec-A', 'epoch 1/3', 'prog'),         // #3
  upd('exec-A', 'prog', 'epoch 2/3'),          // #4
  disp('exec-B', '图表占位', 'chart'),          // #5 另一次执行
  disp('exec-B', '图表占位2', 'chart'),         // #6 同 display_id 两个输出
  upd('exec-B', 'chart', '图表完成'),           // #7 两个都更新
  clr('exec-A', true),                         // #8 wait 清屏：暂不清
  upd('exec-A', 'prog', 'epoch 3/3'),          // #9 旧内容仍在，仍可更新
  disp('exec-A', 'final report'),              // #10 新输出到达 → 先清旧
  clr('exec-B'),                               // #11 立即清屏
  disp('exec-C', '无 display_id 执行'),         // #12
  msg('execute_result', 'exec-C', { data: { 'text/plain': '不回放' } }), // #13 只占序号
  disp('exec-D', null, 'png-only'),            // #14 无 text/plain：不可见但属新增输出
];

/* ---------- 解析器 ---------- */
console.log('IopubParser');
ok('整块读入解析全部消息', () => {
  const buf = Buffer.from(JSON.stringify(sample), 'utf8');
  const p = new IopubParser();
  const out = p.push(buf, true);
  assert.strictEqual(out.length, sample.length);
  assert.strictEqual(p.error, null);
  assert.deepStrictEqual(out, sample);
});

ok('逐字节读入结果与整块一致', () => {
  const buf = Buffer.from(JSON.stringify(sample), 'utf8');
  const p = new IopubParser();
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(...p.push(buf.subarray(i, i + 1)));
  out.push(...p.push(null, true));
  assert.strictEqual(p.error, null);
  assert.deepStrictEqual(out, sample);
});

ok('随机块大小读入结果一致', () => {
  const buf = Buffer.from(JSON.stringify(sample), 'utf8');
  const p = new IopubParser();
  const out = [];
  let i = 0, rnd = 7;
  while (i < buf.length) {
    rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
    const n = 1 + (rnd % 97);
    out.push(...p.push(buf.subarray(i, i + n)));
    i += n;
  }
  out.push(...p.push(null, true));
  assert.strictEqual(p.error, null);
  assert.deepStrictEqual(out, sample);
});

ok('多字节 UTF-8 字符跨块不读坏', () => {
  const text = JSON.stringify([disp('e', '中文😀输出')]);
  const buf = Buffer.from(text, 'utf8');
  const p = new IopubParser();
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(...p.push(buf.subarray(i, i + 1)));
  out.push(...p.push(null, true));
  assert.strictEqual(p.error, null);
  assert.strictEqual(out[0].content.data['text/plain'], '中文😀输出');
});

ok('空数组', () => {
  const p = new IopubParser();
  p.push(Buffer.from(' [ \n ] '), true);
  assert.strictEqual(p.count, 0);
  assert.strictEqual(p.error, null);
});

ok('容忍 UTF-8 BOM', () => {
  const p = new IopubParser();
  const out = p.push(Buffer.from('﻿[{"a":1}]'), true);
  assert.strictEqual(p.error, null);
  assert.deepStrictEqual(out, [{ a: 1 }]);
});

ok('消息中途断尾 → truncated，已读消息保留', () => {
  const full = Buffer.from(JSON.stringify(sample), 'utf8');
  const cut = full.subarray(0, Math.floor(full.length * 2 / 3));
  const p = new IopubParser();
  const out = p.push(cut, true);
  assert.strictEqual(p.error.kind, 'truncated');
  assert.ok(out.length > 0 && out.length < sample.length);
  assert.strictEqual(p.error.atCount, out.length);
});

ok('缺少结尾 ] → truncated', () => {
  const p = new IopubParser();
  const out = p.push(Buffer.from('[{"a":1}'), true);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(p.error.kind, 'truncated');
});

ok('JSON 格式错误 → format，已读消息保留', () => {
  const p = new IopubParser();
  const out = p.push(Buffer.from('[{"a":1}, {"b": } ]'), true);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(p.error.kind, 'format');
});

ok('非数组输入 → format', () => {
  const p = new IopubParser();
  p.push(Buffer.from('{"a":1}'), true);
  assert.strictEqual(p.error.kind, 'format');
});

ok('数组后的多余内容 → format', () => {
  const p = new IopubParser();
  const out = p.push(Buffer.from('[1] x'), true);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(p.error.kind, 'format');
});

ok('顶层值可以是任意 JSON 类型', () => {
  const p = new IopubParser();
  const out = p.push(Buffer.from('[1, "two", true, null, 3.5e2, {"x":[]}]'), true);
  assert.strictEqual(p.error, null);
  assert.deepStrictEqual(out, [1, 'two', true, null, 350, { x: [] }]);
});

/* ---------- 回放语义 ---------- */
console.log('ReplayEngine');
function replayAll(list) {
  const e = new ReplayEngine();
  e.addMessages(list);
  return e.live;
}

ok('display_data 新增输出，只回放 text/plain', () => {
  const st = replayAll([disp('A', 'hello'), disp('A', null), disp('A', 'world')]);
  const outs = st.execs.get('A').outputs;
  assert.strictEqual(outs.length, 2);
  assert.strictEqual(outs[0].text, 'hello');
  assert.strictEqual(outs[1].text, 'world');
});

ok('update_display_data 更新所有仍可见的同 display_id 输出（跨执行）', () => {
  const st = replayAll([
    disp('A', 'x1', 'd'), disp('B', 'x2', 'd'), disp('B', 'y', 'e'),
    upd('C', 'd', 'UPD')
  ]);
  assert.strictEqual(st.execs.get('A').outputs[0].text, 'UPD');
  assert.strictEqual(st.execs.get('B').outputs[0].text, 'UPD');
  assert.strictEqual(st.execs.get('B').outputs[1].text, 'y');
});

ok('clear_output 立即清屏（只清该次执行）', () => {
  const st = replayAll([disp('A', 'a'), disp('B', 'b'), clr('A')]);
  assert.strictEqual(st.execs.get('A').outputs.length, 0);
  assert.strictEqual(st.execs.get('B').outputs.length, 1);
});

ok('clear_output wait=true：等该次执行新增输出才清旧内容', () => {
  const st = replayAll([
    disp('A', 'old1'), disp('A', 'old2'),
    clr('A', true),
    disp('B', 'other'),          // 别的执行新增输出：不触发
    upd('A', null, 'x'),         // update 不触发清屏
  ]);
  const exA = st.execs.get('A');
  assert.strictEqual(exA.pendingClear, true);
  assert.strictEqual(exA.outputs.length, 2); // 旧内容仍在
  const st2 = replayAll([
    disp('A', 'old1'), clr('A', true), disp('A', 'new')
  ]);
  const outs = st2.execs.get('A').outputs;
  assert.strictEqual(outs.length, 1);
  assert.strictEqual(outs[0].text, 'new');
});

ok('wait 清屏后 update 命中的是新输出', () => {
  const st = replayAll([
    disp('A', 'old', 'd'), clr('A', true), disp('A', 'new', 'd'), upd('A', 'd', 'new2')
  ]);
  const outs = st.execs.get('A').outputs;
  assert.strictEqual(outs.length, 1);
  assert.strictEqual(outs[0].text, 'new2');
});

ok('png-only 的 display_data 不可见，但会触发 wait 清屏', () => {
  const st = replayAll([disp('A', 'old'), clr('A', true), disp('A', null)]);
  assert.strictEqual(st.execs.get('A').outputs.length, 0);
  assert.strictEqual(st.execs.get('A').pendingClear, false);
});

ok('其余消息只占序号', () => {
  const st = replayAll([stream('A', 'x'), msg('status', 'A', {}), disp('A', 'v')]);
  assert.strictEqual(st.execs.get('A').outputs.length, 1);
  assert.strictEqual(st.execs.get('A').outputs[0].seqCreated, 3);
});

ok('无 parent_header 的消息归入占位执行', () => {
  const st = replayAll([disp(null, 'orphan')]);
  assert.ok(st.execs.get('(无 parent)'));
});

ok('text/plain 为字符串数组时拼接', () => {
  const m = msg('display_data', 'A', { data: { 'text/plain': ['line1\n', 'line2'] } });
  const st = replayAll([m]);
  assert.strictEqual(st.execs.get('A').outputs[0].text, 'line1\nline2');
});

ok('viewAt 历史位置与逐步回放一致', () => {
  const e = new ReplayEngine();
  e.addMessages(sample);
  // 逐位置重放对比
  const ref = newState();
  for (let seq = 0; seq <= sample.length; seq++) {
    if (seq > 0) applyMsg(ref, sample[seq - 1], seq);
    assert.strictEqual(signature(e.viewAt(seq)), signature(ref), 'seq=' + seq);
  }
});

ok('完整样例各位置画面符合预期', () => {
  const e = new ReplayEngine();
  e.addMessages(sample);
  // #9 之后：exec-A 仍有旧输出（wait 未触发），prog 已更新为 epoch 3/3
  let st = e.viewAt(9);
  let outs = st.execs.get('exec-A').outputs;
  assert.deepStrictEqual(outs.map(o => o.text), ['loss=0.9', 'epoch 3/3']);
  // #10：新输出到达，先清旧 → 只剩 final report
  st = e.viewAt(10);
  outs = st.execs.get('exec-A').outputs;
  assert.deepStrictEqual(outs.map(o => o.text), ['final report']);
  // #7：exec-B 两个 chart 输出都被更新
  st = e.viewAt(7);
  outs = st.execs.get('exec-B').outputs;
  assert.deepStrictEqual(outs.map(o => o.text), ['图表完成', '图表完成']);
  // #11：exec-B 被立即清屏
  st = e.viewAt(11);
  assert.strictEqual(st.execs.get('exec-B').outputs.length, 0);
});

/* ---------- 逐字节 / 整块全位置一致性 ---------- */
console.log('一致性（逐字节 vs 整块）');
function sigsFor(chunksFn, buf) {
  const p = new IopubParser();
  const e = new ReplayEngine();
  const sigs = [signature(e.live)];
  chunksFn(buf, (chunk, final) => {
    const msgs = p.push(chunk, final);
    for (const m of msgs) {          // 逐条应用，记录每个位置的画面签名
      e.addMessages([m]);
      sigs.push(signature(e.live));
    }
  });
  return { sigs, err: p.error && p.error.kind, count: p.count };
}
function checkConsistency(buf, label) {
  const whole = sigsFor((b, feed) => feed(b, true), buf);
  const bytewise = sigsFor((b, feed) => {
    for (let i = 0; i < b.length; i++) feed(b.subarray(i, i + 1));
    feed(null, true);
  }, buf);
  assert.strictEqual(bytewise.count, whole.count, label + ': 消息数不一致');
  assert.strictEqual(bytewise.err, whole.err, label + ': 错误状态不一致');
  assert.strictEqual(bytewise.sigs.length, whole.sigs.length, label + ': 位置数不一致');
  for (let i = 0; i < whole.sigs.length; i++) {
    assert.strictEqual(bytewise.sigs[i], whole.sigs[i], label + ': 位置 ' + i + ' 画面不一致');
  }
}

ok('完整录包：逐字节与整块在每个位置画面一致', () => {
  checkConsistency(Buffer.from(JSON.stringify(sample), 'utf8'), '完整');
});

ok('断尾录包：逐字节与整块在每个位置画面一致', () => {
  const full = Buffer.from(JSON.stringify(sample), 'utf8');
  checkConsistency(full.subarray(0, Math.floor(full.length * 0.6)), '断尾');
});

ok('生成的示例录包文件通过一致性检查', () => {
  for (const f of ['iopub_sample.json', 'iopub_truncated.json', 'iopub_large.json']) {
    const p = path.join(__dirname, '..', 'sample', f);
    if (!fs.existsSync(p)) { console.log('    (跳过，文件未生成: ' + f + ')'); continue; }
    checkConsistency(fs.readFileSync(p), f);
  }
});

console.log('\n' + passed + ' 项测试' + (process.exitCode ? '存在失败' : '全部通过'));
