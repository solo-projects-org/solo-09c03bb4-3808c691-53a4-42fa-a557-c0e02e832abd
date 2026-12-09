/*
 * 页面逻辑：流式加载录包 → 逐条解析 → 按序号回放/回看。
 * 依赖 engine.js 暴露的 IopubEngine（纯逻辑，无 DOM）。
 */
/* global IopubEngine */
(function () {
  'use strict';

  var IopubParser = IopubEngine.IopubParser;
  var ReplayEngine = IopubEngine.ReplayEngine;
  var signature = IopubEngine.signature;
  var textOf = IopubEngine.textOf;
  var displayIdOf = IopubEngine.displayIdOf;

  function $(id) { return document.getElementById(id); }
  var els = {
    fileInput: $('fileInput'),
    btnSample: $('btnSample'),
    btnSampleTrunc: $('btnSampleTrunc'),
    btnSampleLarge: $('btnSampleLarge'),
    btnCheck: $('btnCheck'),
    status: $('status'),
    banner: $('banner'),
    checkBanner: $('checkBanner'),
    btnFollow: $('btnFollow'),
    followState: $('followState'),
    pos: $('pos'),
    posNum: $('posNum'),
    posLabel: $('posLabel'),
    outputs: $('outputs'),
    msglist: $('msglist'),
    msginner: $('msginner')
  };

  var ROW_H = 26; // 消息列表行高（与 style.css 中 .row 的高度一致）

  // ---------- 全局状态 ----------
  var parser = null;
  var engine = null;
  var chunks = [];      // 原始字节块（一致性自检用）
  var byteLen = 0;
  var reader = null;
  var loadToken = 0;
  var loading = false;
  var follow = true;    // 是否跟随最新位置
  var viewPos = 0;      // 当前查看的序号（已应用前 viewPos 条消息）
  var srcName = '';
  var renderQueued = false;
  var rowCache = [];    // 消息列表每行的缓存

  /* ============================== 加载 ============================== */

  function reset() {
    if (reader) { try { reader.cancel(); } catch (e) { /* ignore */ } }
    reader = null;
    parser = new IopubParser();
    engine = new ReplayEngine();
    chunks = [];
    byteLen = 0;
    loading = false;
    follow = true;
    viewPos = 0;
    rowCache = [];
    els.banner.hidden = true;
    els.checkBanner.hidden = true;
    els.msglist.scrollTop = 0;
  }

  function loadStream(stream, name) {
    var my = ++loadToken;
    reset();
    loading = true;
    srcName = name;
    reader = stream.getReader();

    function pump() {
      reader.read().then(function (r) {
        if (my !== loadToken) return; // 已被新的加载取代
        var msgs = parser.push(r.done ? null : r.value, r.done);
        if (!r.done && r.value) { chunks.push(r.value); byteLen += r.value.byteLength; }
        if (msgs.length) engine.addMessages(msgs);
        if (follow) viewPos = engine.messages.length;
        scheduleRender();
        if (parser.error) {
          loading = false;
          showBanner(els.banner, parser.error.kind === 'truncated' ? 'warn' : 'error',
            (parser.error.kind === 'truncated' ? '录包断尾：' : 'JSON 格式错误：') +
            parser.error.message + '。已成功解析的 ' + parser.error.atCount +
            ' 条完整消息不受影响，仍可正常回看。');
          try { reader.cancel(); } catch (e) { /* ignore */ }
          scheduleRender();
          return;
        }
        if (r.done) {
          loading = false;
          scheduleRender();
          return;
        }
        pump();
      }, function (err) {
        if (my !== loadToken) return;
        loading = false;
        showBanner(els.banner, 'error', '读取失败：' + err.message);
        scheduleRender();
      });
    }
    pump();
  }

  function loadFile(file) {
    if (!file) return;
    loadStream(file.stream(), file.name + '（' + fmtBytes(file.size) + '）');
  }

  function loadSample(url, label) {
    fetch(url).then(function (resp) {
      if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
      loadStream(resp.body, label);
    }).catch(function (e) {
      showBanner(els.banner, 'error',
        '无法加载示例（' + e.message + '）。请通过 Docker Compose 或任意 HTTP 服务访问本页面，不要直接用 file:// 打开。');
    });
  }

  /* ============================== 渲染 ============================== */

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      renderAll();
    });
  }

  function renderAll() {
    var total = engine ? engine.messages.length : 0;
    if (follow) viewPos = total;
    if (viewPos > total) viewPos = total;

    // 状态行
    var execCount = engine ? engine.live.execOrder.length : 0;
    var parts = [];
    parts.push(srcName ? '来源：' + srcName : '未加载录包');
    parts.push('已解析 ' + total + ' 条消息');
    parts.push(execCount + ' 次单元执行');
    parts.push(loading ? '读取中…' : (parser && parser.error ? '已停止（见上方提示）' : '读取完成'));
    els.status.textContent = parts.join(' · ');

    // 位置控件
    els.pos.max = total;
    els.pos.value = viewPos;
    els.posNum.max = total;
    if (document.activeElement !== els.posNum) els.posNum.value = viewPos;
    els.posLabel.textContent = '位置 ' + viewPos + ' / ' + total;
    els.followState.textContent = follow ? '跟随最新' : '回看历史';
    els.followState.className = 'follow-state' + (follow ? ' on' : '');
    els.btnFollow.className = follow ? 'active' : '';
    els.btnCheck.disabled = !engine || loading || byteLen === 0;

    renderOutputs();
    renderList();
  }

  function renderOutputs() {
    var total = engine.messages.length;
    if (viewPos === 0) {
      els.outputs.innerHTML = '<div class="placeholder">位置 0：尚未处理任何消息。' +
        (total > 0 ? '拖动滑块或点击右侧消息列表开始回看。' : '') + '</div>';
      return;
    }
    var state = engine.viewAt(viewPos);
    var html = '';
    for (var i = 0; i < state.execOrder.length; i++) {
      var execId = state.execOrder[i];
      var ex = state.execs.get(execId);
      html += '<section class="exec"><header>' +
        '<span class="exec-id" title="' + esc(execId) + '">执行 ' + esc(execId) + '</span>' +
        '<span class="exec-meta">' + ex.outputs.length + ' 个可见输出</span>' +
        (ex.pendingClear ? '<span class="badge wait">已请求 wait 清屏，等待该次执行新增输出</span>' : '') +
        '</header>';
      if (!ex.outputs.length) {
        html += '<div class="empty">（无可见输出）</div>';
      }
      for (var j = 0; j < ex.outputs.length; j++) {
        var o = ex.outputs[j];
        var changed = o.seqCreated === viewPos || o.seqUpdated === viewPos;
        html += '<div class="output' + (changed ? ' changed' : '') + '">' +
          '<div class="meta">输出 #' + o.id +
          ' · 创建于 #' + o.seqCreated +
          (o.updates ? ' · 被更新 ' + o.updates + ' 次，最后于 #' + o.seqUpdated : '') +
          (o.displayId ? ' · display_id: ' + esc(o.displayId) : '') +
          '</div><pre>' + esc(o.text) + '</pre></div>';
      }
      html += '</section>';
    }
    els.outputs.innerHTML = html || '<div class="placeholder">该位置尚无任何单元执行。</div>';
  }

  function typeClass(t) {
    switch (t) {
      case 'display_data': return 't-display';
      case 'update_display_data': return 't-update';
      case 'clear_output': return 't-clear';
      case 'error': return 't-error';
      default: return 't-other';
    }
  }

  function briefOf(m) {
    var t = m && m.header && m.header.msg_type;
    var c = m && m.content && typeof m.content === 'object' ? m.content : {};
    switch (t) {
      case 'display_data': {
        var has = textOf(c.data) !== undefined;
        var id = displayIdOf(c);
        return (has ? 'text/plain ✓' : '无 text/plain（不可回放）') +
               (id ? ' · display_id=' + id : '');
      }
      case 'update_display_data':
        return 'display_id=' + (displayIdOf(c) || '—');
      case 'clear_output':
        return c.wait === true ? 'wait=true（等新增输出再清）' : '立即清屏';
      case 'stream':
        return (c.name || '') + ' ' + String(c.text == null ? '' : c.text).replace(/\s+/g, ' ').slice(0, 40);
      case 'error':
        return (c.ename || '') + ': ' + (c.evalue || '');
      case 'execute_input':
        return String(c.code == null ? '' : c.code).slice(0, 40);
      default:
        return '';
    }
  }

  function renderList() {
    var total = engine.messages.length;
    els.msginner.style.height = (total * ROW_H) + 'px';
    var scrollTop = els.msglist.scrollTop;
    var viewH = els.msglist.clientHeight || 400;
    var start = Math.max(0, Math.floor(scrollTop / ROW_H) - 8);
    var end = Math.min(total, Math.ceil((scrollTop + viewH) / ROW_H) + 8);
    var html = '';
    for (var i = start; i < end; i++) {
      var seq = i + 1;
      if (!rowCache[i]) {
        var m = engine.messages[i];
        var t = m && m.header && m.header.msg_type || '(未知)';
        var ph = m && m.parent_header;
        var execId = ph && ph.msg_id != null ? String(ph.msg_id) : IopubEngine.NO_PARENT;
        rowCache[i] = {
          t: t,
          cls: typeClass(t),
          exec: execId,
          brief: briefOf(m)
        };
      }
      var r = rowCache[i];
      html += '<div class="row ' + r.cls + (seq === viewPos ? ' cur' : '') +
        '" data-seq="' + seq + '" style="top:' + (i * ROW_H) + 'px">' +
        '<span class="seq">#' + seq + '</span>' +
        '<span class="type">' + esc(r.t) + '</span>' +
        '<span class="exec" title="' + esc(r.exec) + '">' + esc(r.exec) + '</span>' +
        '<span class="brief">' + esc(r.brief) + '</span></div>';
    }
    els.msginner.innerHTML = html;
  }

  /* ============================== 位置跳转 ============================== */

  function setPos(p, followMode) {
    var total = engine ? engine.messages.length : 0;
    if (p < 0) p = 0;
    if (p > total) p = total;
    viewPos = p;
    follow = followMode !== undefined ? followMode : (p === total);
    scheduleRender();
  }

  els.pos.addEventListener('input', function () {
    setPos(+els.pos.value);
  });
  els.posNum.addEventListener('change', function () {
    setPos(Math.floor(+els.posNum.value) || 0);
  });
  els.btnFollow.addEventListener('click', function () {
    setPos(engine ? engine.messages.length : 0, true);
  });
  els.msginner.addEventListener('click', function (e) {
    var row = e.target.closest ? e.target.closest('.row') : null;
    if (row) setPos(+row.getAttribute('data-seq'), false);
  });
  els.msglist.addEventListener('scroll', function () { scheduleRender(); });
  document.addEventListener('keydown', function (e) {
    if (!engine) return;
    var ae = document.activeElement;
    if (ae && /INPUT|TEXTAREA/.test(ae.tagName)) return;
    if (e.key === 'ArrowLeft') { setPos(viewPos - 1, false); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setPos(viewPos + 1, false); e.preventDefault(); }
    else if (e.key === 'End') { setPos(engine.messages.length, true); e.preventDefault(); }
    else if (e.key === 'Home') { setPos(0, false); e.preventDefault(); }
  });

  /* ============================== 一致性自检 ============================== */

  // 用指定喂入方式完整跑一遍，返回每个位置的画面签名
  function runMode(all, feedFn, onProgress) {
    var p = new IopubParser();
    var e = new ReplayEngine();
    var sigs = [signature(e.live)];
    return feedFn(all, function (chunk, final) {
      var msgs = p.push(chunk, final);
      for (var i = 0; i < msgs.length; i++) {
        e.addMessages([msgs[i]]);
        sigs.push(signature(e.live));
      }
    }, onProgress).then(function () {
      return { sigs: sigs, err: p.error && (p.error.kind + ': ' + p.error.message), count: p.count };
    });
  }

  function concatChunks() {
    var all = new Uint8Array(byteLen);
    var off = 0;
    for (var i = 0; i < chunks.length; i++) {
      all.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return all;
  }

  function selfCheck() {
    if (!engine || loading || byteLen === 0) return;
    var all = concatChunks();
    els.btnCheck.disabled = true;
    showBanner(els.checkBanner, 'warn', '自检中：正在用「整块」与「逐字节」两种方式重新解析并逐位置比对…');

    var whole, step = 1 << 18;
    runMode(all, function (buf, feed) {
      feed(buf, true);
      return Promise.resolve();
    }).then(function (r1) {
      whole = r1;
      // 逐字节
      return runMode(all, function (buf, feed, onProgress) {
        var i = 0;
        return new Promise(function (resolve) {
          function slice() {
            var end = Math.min(buf.length, i + step);
            for (; i < end; i++) feed(buf.subarray(i, i + 1), false);
            if (i < buf.length) {
              onProgress && onProgress(i, buf.length);
              setTimeout(slice, 0);
            } else {
              feed(null, true);
              resolve();
            }
          }
          slice();
        });
      }, function (done, total) {
        showBanner(els.checkBanner, 'warn',
          '自检中：逐字节读入 ' + Math.floor(done / 1024) + ' / ' + Math.floor(total / 1024) + ' KB…');
      });
    }).then(function (bytewise) {
      var problems = [];
      if (bytewise.count !== whole.count) {
        problems.push('消息数不一致（整块 ' + whole.count + '，逐字节 ' + bytewise.count + '）');
      }
      if (bytewise.err !== whole.err) {
        problems.push('错误状态不一致（整块 ' + (whole.err || '无') + '，逐字节 ' + (bytewise.err || '无') + '）');
      }
      var n = Math.min(whole.sigs.length, bytewise.sigs.length);
      var firstDiff = -1;
      for (var i = 0; i < n; i++) {
        if (whole.sigs[i] !== bytewise.sigs[i]) { firstDiff = i; break; }
      }
      if (firstDiff >= 0) problems.push('位置 ' + firstDiff + ' 的画面不一致');
      if (whole.sigs.length !== bytewise.sigs.length) problems.push('位置总数不一致');

      var liveSig = signature(engine.live);
      var mainMatch = liveSig === whole.sigs[whole.sigs.length - 1];

      if (problems.length === 0) {
        showBanner(els.checkBanner, 'ok',
          '自检通过：整块读入与逐字节读入在全部 ' + whole.sigs.length +
          ' 个位置（0…' + engine.messages.length + '）的画面完全一致' +
          (whole.err ? '；两种读法报告相同的错误（' + whole.err + '）' : '') +
          (mainMatch ? '；与当前页面加载结果也一致。' : '；但与当前页面加载结果不一致！'));
        if (!mainMatch) {
          showBanner(els.checkBanner, 'error', '自检发现当前加载结果与重放结果不一致，请反馈此问题。');
        }
      } else {
        showBanner(els.checkBanner, 'error', '自检失败：' + problems.join('；'));
      }
      els.btnCheck.disabled = false;
    }).catch(function (e) {
      showBanner(els.checkBanner, 'error', '自检异常：' + e.message);
      els.btnCheck.disabled = false;
    });
  }

  /* ============================== 工具 ============================== */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  function showBanner(el, kind, text) {
    el.className = 'banner ' + kind;
    el.textContent = text;
    el.hidden = false;
  }

  /* ============================== 事件绑定 ============================== */

  els.fileInput.addEventListener('change', function () {
    loadFile(els.fileInput.files[0]);
    els.fileInput.value = '';
  });
  els.btnSample.addEventListener('click', function () { loadSample('sample/iopub_sample.json', '内置示例'); });
  els.btnSampleTrunc.addEventListener('click', function () { loadSample('sample/iopub_truncated.json', '截断示例'); });
  els.btnSampleLarge.addEventListener('click', function () { loadSample('sample/iopub_large.json', '大型示例'); });
  els.btnCheck.addEventListener('click', selfCheck);

  document.addEventListener('dragover', function (e) { e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
  });

  reset();
  renderAll();
})();
