'use strict';
/*
 * app.js 的 DOM 冒烟测试（无浏览器环境，用最小 DOM 桩驱动页面逻辑）：
 *   node test/app.smoke.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

/* ---------- 最小 DOM 桩 ---------- */
function makeEl(id) {
  return {
    id,
    listeners: {},
    hidden: false,
    className: '',
    textContent: '',
    innerHTML: '',
    style: {},
    value: '',
    max: '',
    min: '',
    disabled: false,
    scrollTop: 0,
    clientHeight: 600,
    files: [],
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
    dispatch(ev, arg) { (this.listeners[ev] || []).forEach(f => f.call(this, arg || { target: this })); }
  };
}

const elements = {};
const documentListeners = {};
const documentStub = {
  getElementById(id) { return elements[id] || (elements[id] = makeEl(id)); },
  addEventListener(ev, fn) { (documentListeners[ev] = documentListeners[ev] || []).push(fn); },
  activeElement: null
};

const raf = cb => setTimeout(cb, 0);

/* ---------- 加载被测代码 ---------- */
const engine = require('../web/engine.js');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
new Function('document', 'requestAnimationFrame', 'IopubEngine', 'fetch', appSrc)(
  documentStub, raf, engine, undefined);

/* ---------- 工具 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(cond, what, timeoutMs = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('等待超时: ' + what);
    await sleep(20);
  }
}
function dropFile(name, buf, chunkSize) {
  const fakeFile = {
    name, size: buf.length,
    stream() {
      return new ReadableStream({
        start(ctrl) {
          let i = 0;
          while (i < buf.length) {
            const n = Math.min(chunkSize, buf.length - i);
            ctrl.enqueue(buf.subarray(i, i + n));
            i += n;
          }
          ctrl.close();
        }
      });
    }
  };
  documentListeners.drop.forEach(f => f({
    preventDefault() {}, dataTransfer: { files: [fakeFile] }
  }));
}

let passed = 0;
function ok(name, cond) {
  try { cond(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.message); process.exitCode = 1; }
}

(async function main() {
  const sampleBuf = fs.readFileSync(path.join(__dirname, '..', 'sample', 'iopub_sample.json'));
  const truncBuf = fs.readFileSync(path.join(__dirname, '..', 'sample', 'iopub_truncated.json'));

  console.log('app.js 冒烟测试');

  /* ---- 加载完整示例（以 997 字节小块流式喂入） ---- */
  dropFile('iopub_sample.json', sampleBuf, 997);
  await waitFor(() => elements.status.textContent.includes('已解析 42 条消息') &&
                      elements.status.textContent.includes('读取完成'), '完整示例读取完成');

  ok('状态行显示 42 条消息', () =>
    assert.ok(elements.status.textContent.includes('已解析 42 条消息')));
  ok('最新画面包含 cell1 最终输出', () =>
    assert.ok(elements.outputs.innerHTML.includes('训练完成：最佳 loss=0.3000')));
  ok('同 display_id 的两个输出都被 update 更新', () => {
    const n = elements.outputs.innerHTML.split('[曲线] 已渲染 (3000 点)').length - 1;
    assert.strictEqual(n, 2);
  });
  ok('无 display_id 的输出未被 update 影响', () =>
    assert.ok(elements.outputs.innerHTML.includes('图注：蓝=训练 橙=验证')));
  ok('立即清屏的执行显示无可见输出', () =>
    assert.ok(elements.outputs.innerHTML.includes('（无可见输出）')));
  ok('cell5 的 wait 清屏未触发，旧内容保留', () =>
    assert.ok(elements.outputs.innerHTML.includes('中间结果：epoch 1 快照')));
  ok('完整录包无错误横幅', () => assert.strictEqual(elements.banner.hidden, true));
  ok('消息列表已虚拟渲染', () => {
    assert.strictEqual(elements.msginner.style.height, (42 * 26) + 'px');
    assert.ok(elements.msginner.innerHTML.includes('#1'));
    assert.ok(!elements.msginner.innerHTML.includes('#42')); // 视口外的行不渲染
  });
  ok('跟随最新状态', () =>
    assert.ok(elements.followState.textContent.includes('跟随最新')));

  /* ---- 列表滚动到底部后渲染最后一行 ---- */
  elements.msglist.scrollTop = 42 * 26;
  elements.msglist.dispatch('scroll');
  await waitFor(() => elements.msginner.innerHTML.includes('#42'), '滚动后渲染 #42');
  ok('滚动到底部可见 #42', () =>
    assert.ok(elements.msginner.innerHTML.includes('#42')));

  /* ---- 回看到历史位置 ---- */
  elements.pos.value = '6';
  elements.pos.dispatch('input');
  await waitFor(() => elements.posLabel.textContent.includes('位置 6 / 42'), '滑块跳到 6');
  ok('位置 6 显示当时的两条输出', () => {
    assert.ok(elements.outputs.innerHTML.includes('初始权重 std=0.02'));
    assert.ok(elements.outputs.innerHTML.includes('epoch 1/3'));
    assert.ok(!elements.outputs.innerHTML.includes('训练完成'));
  });
  ok('进入回看历史状态', () =>
    assert.ok(elements.followState.textContent.includes('回看历史')));

  /* ---- 点击消息列表跳转 ---- */
  elements.msginner.dispatch('click', {
    target: { closest: () => ({ getAttribute: () => '14' }) }
  });
  await waitFor(() => elements.posLabel.textContent.includes('位置 14 / 42'), '列表跳到 14');
  ok('位置 14 时 wait 清屏已触发，只剩新输出', () => {
    assert.ok(elements.outputs.innerHTML.includes('训练完成'));
    assert.ok(!elements.outputs.innerHTML.includes('初始权重 std=0.02'));
  });

  /* ---- 回到最新 ---- */
  elements.btnFollow.dispatch('click');
  await waitFor(() => elements.posLabel.textContent.includes('位置 42 / 42'), '回到最新');
  ok('恢复跟随最新', () =>
    assert.ok(elements.followState.textContent.includes('跟随最新')));

  /* ---- 一致性自检（完整示例） ---- */
  elements.btnCheck.dispatch('click');
  await waitFor(() => !elements.checkBanner.hidden &&
    (elements.checkBanner.className.includes('ok') || elements.checkBanner.className.includes('error')),
    '自检完成', 60000);
  ok('完整示例自检通过', () => {
    assert.ok(elements.checkBanner.className.includes('ok'), elements.checkBanner.textContent);
    assert.ok(elements.checkBanner.textContent.includes('43 个位置'));
  });

  /* ---- 加载截断示例 ---- */
  dropFile('iopub_truncated.json', truncBuf, 2048);
  await waitFor(() => !elements.banner.hidden, '断尾提示出现');
  ok('断尾提示为 warn 级别且内容正确', () => {
    assert.ok(elements.banner.className.includes('warn'));
    assert.ok(elements.banner.textContent.includes('断尾'));
    assert.ok(elements.banner.textContent.includes('仍可正常回看'));
  });
  ok('已解析的完整消息仍可回看', () => {
    const m = elements.status.textContent.match(/已解析 (\d+) 条消息/);
    assert.ok(m && +m[1] > 10 && +m[1] < 42, elements.status.textContent);
    assert.ok(elements.outputs.innerHTML.length > 0);
  });

  /* ---- 截断示例自检：两种读法应报告相同的断尾 ---- */
  await waitFor(() => elements.btnCheck.disabled === false, '自检按钮可用');
  elements.btnCheck.dispatch('click');
  await waitFor(() => !elements.checkBanner.hidden &&
    (elements.checkBanner.className.includes('ok') || elements.checkBanner.className.includes('error')),
    '截断示例自检完成', 60000);
  ok('截断示例自检通过（两种读法一致报告断尾）', () => {
    assert.ok(elements.checkBanner.className.includes('ok'), elements.checkBanner.textContent);
    assert.ok(elements.checkBanner.textContent.includes('truncated'));
  });

  console.log('\n' + passed + ' 项冒烟测试' + (process.exitCode ? '存在失败' : '全部通过'));
})().catch(e => { console.error(e); process.exitCode = 1; });
