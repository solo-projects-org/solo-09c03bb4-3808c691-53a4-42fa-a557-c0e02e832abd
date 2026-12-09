/*
 * Jupyter IOPub 录包回放引擎（纯逻辑，无 DOM 依赖，可在浏览器与 Node 中运行）
 *
 * - IopubParser  : 增量解析“UTF-8 JSON 数组”格式的 IOPub 录包。
 *                  数据可以按任意粒度喂入（逐字节 / 任意小块 / 整块），
 *                  只有完整的消息才会被产出，因此任何读法下第 N 条消息之后的
 *                  画面完全一致。断尾 / JSON 格式错误会记录到 parser.error，
 *                  已成功解析的消息不受影响。
 * - ReplayEngine : 按序号回放消息，维护每次单元执行（parent_header.msg_id）
 *                  的可见输出列表，支持按序号回看任意历史位置。
 */
(function (global) {
  'use strict';

  var WS = { ' ': 1, '\t': 1, '\n': 1, '\r': 1 };
  var NO_PARENT = '(无 parent)';

  /* ============================== 流式解析器 ============================== */

  /**
   * 状态机：
   *   start        期望 '['
   *   valueOrEnd   期望第一个值或 ']'
   *   needValue    期望一个值（',' 之后）
   *   value        正在扫描一个值
   *   commaOrEnd   期望 ',' 或 ']'
   *   done         已见 ']'，之后只允许空白
   *   error        出错（见 this.error）
   */
  function IopubParser() {
    this.decoder = new TextDecoder('utf-8'); // 流式解码，跨块的 UTF-8 字符不会读坏
    this.buf = '';        // 当前扫描窗口
    this.pos = 0;         // 窗口内扫描位置
    this.pend = [];       // 已解码、尚未并入窗口的字符串片段
    this.final = false;   // 是否已收到最后一块数据
    this.state = 'start';
    this.count = 0;       // 已产出的完整消息数
    this.error = null;    // {kind:'truncated'|'format', message, atCount}
    // ---- 单个值的扫描状态 ----
    this.vMode = null;    // 'struct' | 'string' | 'atom'
    this.vDepth = 0;
    this.vInStr = false;
    this.vEsc = false;
    this.vStart = 0;      // 当前值在 buf 中的起点
    this.vRaw = '';       // 当前值已被滚出窗口的原始文本
  }

  /**
   * 喂入一块数据。
   * @param {Uint8Array|string|null} chunk 字节块或字符串
   * @param {boolean} final 是否为最后一块
   * @returns {Array} 本次新解析出的完整消息（可能为空数组）
   */
  IopubParser.prototype.push = function (chunk, final) {
    if (this.error) return [];
    if (typeof chunk === 'string') {
      if (chunk) this.pend.push(chunk);
    } else if (chunk && chunk.byteLength) {
      this.pend.push(this.decoder.decode(chunk, { stream: !final }));
    }
    if (final) {
      var tail = this.decoder.decode();
      if (tail) this.pend.push(tail);
      this.final = true;
    }
    var out = [];
    this._run(out);
    return out;
  };

  // 窗口用尽时把待处理片段并入窗口（非值扫描状态使用）
  IopubParser.prototype._more = function () {
    if (this.pos < this.buf.length) return true;
    if (!this.pend.length) return false;
    this.buf = this.pend.join('');
    this.pend.length = 0;
    this.pos = 0;
    return this.buf.length > 0;
  };

  // 值扫描中途窗口用尽：保留已扫描的原始文本，拉取更多数据
  IopubParser.prototype._needMore = function () {
    this.vRaw += this.buf.slice(this.vStart, this.pos);
    this.vStart = this.pos; // 已并入 vRaw，避免重复累计
    if (this.pos >= this.buf.length && this.pend.length) {
      this.buf = this.pend.join('');
      this.pend.length = 0;
      this.pos = 0;
      this.vStart = 0;
    }
    return this.pos < this.buf.length;
  };

  IopubParser.prototype._skipWs = function () {
    for (;;) {
      var b = this.buf, i = this.pos;
      while (i < b.length && WS[b[i]]) i++;
      this.pos = i;
      if (i < b.length) return true;
      if (!this._more()) return false;
    }
  };

  IopubParser.prototype._fail = function (kind, message) {
    this.state = 'error';
    this.error = { kind: kind, message: message, atCount: this.count };
  };

  // 数据耗尽且 final 时，根据所处状态判断是否“断尾”
  IopubParser.prototype._eof = function () {
    if (!this.final || this.error) return;
    switch (this.state) {
      case 'done':
        break; // 正常结束
      case 'start':
        this._fail('format', '文件为空，或不包含 JSON 数组');
        break;
      case 'valueOrEnd':
      case 'needValue':
        this._fail('truncated',
          '录包在第 ' + (this.count + 1) + ' 条消息之前被截断（JSON 数组未闭合）');
        break;
      case 'value':
        this._fail('truncated',
          '录包在第 ' + (this.count + 1) + ' 条消息中途被截断');
        break;
      case 'commaOrEnd':
        this._fail('truncated',
          '录包缺少结尾的 "]"（JSON 数组未闭合）');
        break;
    }
  };

  IopubParser.prototype._emit = function (out, endIdx) {
    var raw = this.vRaw + this.buf.slice(this.vStart, endIdx);
    var msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      this._fail('format', '第 ' + (this.count + 1) + ' 条消息 JSON 解析失败：' + e.message);
      return;
    }
    this.count++;
    out.push(msg);
    this.state = 'commaOrEnd';
    this.vRaw = '';
  };

  // 扫描一个值；返回 true 表示可以继续（值已完成或已拉到新数据），false 表示数据耗尽
  IopubParser.prototype._scanValue = function (out) {
    var b = this.buf, i = this.pos, c;
    if (this.vMode === 'struct') {
      while (i < b.length) {
        c = b[i];
        if (this.vInStr) {
          if (this.vEsc) this.vEsc = false;
          else if (c === '\\') this.vEsc = true;
          else if (c === '"') this.vInStr = false;
        } else {
          if (c === '"') this.vInStr = true;
          else if (c === '{' || c === '[') this.vDepth++;
          else if (c === '}' || c === ']') {
            this.vDepth--;
            if (this.vDepth === 0) {
              this.pos = i + 1;
              this._emit(out, i + 1);
              return true;
            }
          }
        }
        i++;
      }
      this.pos = i;
      return this._needMore();
    }
    if (this.vMode === 'string') {
      while (i < b.length) {
        c = b[i];
        if (this.vEsc) this.vEsc = false;
        else if (c === '\\') this.vEsc = true;
        else if (c === '"') {
          this.pos = i + 1;
          this._emit(out, i + 1);
          return true;
        }
        i++;
      }
      this.pos = i;
      return this._needMore();
    }
    // atom：数字 / true / false / null，读到分隔符为止
    while (i < b.length) {
      c = b[i];
      if (c === ',' || c === ']' || c === '}' || WS[c]) {
        this.pos = i;
        this._emit(out, i);
        return true;
      }
      i++;
    }
    this.pos = i;
    return this._needMore();
  };

  IopubParser.prototype._run = function (out) {
    while (this.state !== 'error') {
      var st = this.state;
      if (st === 'value') {
        if (!this._scanValue(out)) { this._eof(); return; }
        continue;
      }
      if (!this._skipWs()) { this._eof(); return; }
      var c = this.buf[this.pos];
      if (st === 'start') {
        if (c === '\uFEFF') { this.pos++; continue; } // 容忍 UTF-8 BOM
        if (c !== '[') {
          this._fail('format', '文件不是 JSON 数组：期望 "["，遇到 ' + JSON.stringify(c));
          return;
        }
        this.pos++;
        this.state = 'valueOrEnd';
        continue;
      }
      if (st === 'done') {
        this._fail('format', 'JSON 数组结束后存在多余内容 ' + JSON.stringify(c));
        return;
      }
      if (st === 'commaOrEnd') {
        if (c === ',') { this.pos++; this.state = 'needValue'; continue; }
        if (c === ']') { this.pos++; this.state = 'done'; continue; }
        this._fail('format',
          '第 ' + this.count + ' 条消息之后期望 "," 或 "]"，遇到 ' + JSON.stringify(c));
        return;
      }
      // valueOrEnd / needValue：开始扫描一个值
      if (st === 'valueOrEnd' && c === ']') { this.pos++; this.state = 'done'; continue; }
      this.vStart = this.pos;
      this.vRaw = '';
      if (c === '{' || c === '[') {
        this.vMode = 'struct'; this.vDepth = 0; this.vInStr = false; this.vEsc = false;
      } else if (c === '"') {
        this.vMode = 'string'; this.vInStr = true; this.vEsc = false;
        this.pos++; // 扫描器从开引号之后开始找闭引号（vStart 仍指向开引号）
      } else if (c === '-' || (c >= '0' && c <= '9') || c === 't' || c === 'f' || c === 'n') {
        this.vMode = 'atom';
      } else {
        this._fail('format', '第 ' + (this.count + 1) + ' 条消息的起始字符无效：' + JSON.stringify(c));
        return;
      }
      this.state = 'value';
    }
  };

  /* ============================== 回放引擎 ============================== */

  function newState() {
    return { execOrder: [], execs: new Map(), nextOutId: 1 };
  }

  function cloneState(s) {
    var execs = new Map();
    s.execs.forEach(function (v, k) {
      execs.set(k, {
        pendingClear: v.pendingClear,
        outputs: v.outputs.map(function (o) { return Object.assign({}, o); })
      });
    });
    return { execOrder: s.execOrder.slice(), execs: execs, nextOutId: s.nextOutId };
  }

  function getExec(state, id) {
    var ex = state.execs.get(id);
    if (!ex) {
      ex = { pendingClear: false, outputs: [] };
      state.execs.set(id, ex);
      state.execOrder.push(id);
    }
    return ex;
  }

  // 只回放 text/plain；多行形式（字符串数组）按 Jupyter 约定拼接
  function textOf(data) {
    if (!data || typeof data !== 'object') return undefined;
    var v = data['text/plain'];
    if (v === undefined || v === null) return undefined;
    return Array.isArray(v) ? v.join('') : String(v);
  }

  // display_id 可能在 content.display_id，也可能在 content.transient.display_id
  function displayIdOf(content) {
    if (!content || typeof content !== 'object') return null;
    var id = content.display_id;
    if (id === undefined || id === null) {
      var t = content.transient;
      if (t && typeof t === 'object') id = t.display_id;
    }
    return (id === undefined || id === null) ? null : String(id);
  }

  /**
   * 把第 seq 条消息应用到 state 上（seq 从 1 开始）。
   * 只有 display_data / update_display_data / clear_output 会改变画面，
   * 其余消息只占序号。
   */
  function applyMsg(state, msg, seq) {
    var type = msg && msg.header && msg.header.msg_type;
    var ph = msg && msg.parent_header;
    var execId = ph && ph.msg_id !== undefined && ph.msg_id !== null ? String(ph.msg_id) : NO_PARENT;
    var content = msg && msg.content && typeof msg.content === 'object' ? msg.content : {};
    var ex, text, id;
    switch (type) {
      case 'display_data': {
        ex = getExec(state, execId);
        // 该次执行此前有 wait=true 的清屏：新增输出到达，先清旧内容
        if (ex.pendingClear) { ex.outputs = []; ex.pendingClear = false; }
        text = textOf(content.data);
        if (text !== undefined) {
          ex.outputs.push({
            id: state.nextOutId++,
            displayId: displayIdOf(content),
            text: text,
            seqCreated: seq,
            seqUpdated: seq,
            updates: 0
          });
        }
        break;
      }
      case 'update_display_data': {
        id = displayIdOf(content);
        if (id === null) break;
        text = textOf(content.data);
        if (text === undefined) break;
        // 更新所有仍可见的同 display_id 输出（不限于同一次执行）
        state.execs.forEach(function (ex2) {
          ex2.outputs.forEach(function (o) {
            if (o.displayId === id) {
              o.text = text;
              o.seqUpdated = seq;
              o.updates++;
            }
          });
        });
        break;
      }
      case 'clear_output': {
        ex = getExec(state, execId);
        if (content.wait === true) {
          ex.pendingClear = true; // 等该次执行新增输出时才清旧内容
        } else {
          ex.outputs = [];        // 立即清屏
          ex.pendingClear = false;
        }
        break;
      }
      default:
        break; // 其余消息只占序号
    }
  }

  function ReplayEngine() {
    this.messages = [];      // 全部已解析消息（下标 i 对应序号 i+1）
    this.live = newState();  // 最新位置的画面
    this.snapshots = [];     // 定期快照，加速历史位置回看
    this.snapEvery = 256;
    this.typeCounts = Object.create(null);
  }

  ReplayEngine.prototype.addMessages = function (list) {
    for (var k = 0; k < list.length; k++) {
      var msg = list[k];
      this.messages.push(msg);
      var seq = this.messages.length;
      var type = msg && msg.header && msg.header.msg_type || '(未知)';
      this.typeCounts[type] = (this.typeCounts[type] || 0) + 1;
      applyMsg(this.live, msg, seq);
      if (seq % this.snapEvery === 0) {
        this.snapshots.push({ seq: seq, state: cloneState(this.live) });
      }
    }
  };

  /** 序号 seq 处（已应用前 seq 条消息）的画面；seq === 已读消息数时返回最新画面 */
  ReplayEngine.prototype.viewAt = function (seq) {
    var n = this.messages.length;
    if (seq >= n) return this.live;
    var snap = null;
    for (var i = this.snapshots.length - 1; i >= 0; i--) {
      if (this.snapshots[i].seq <= seq) { snap = this.snapshots[i]; break; }
    }
    var state = snap ? cloneState(snap.state) : newState();
    var from = snap ? snap.seq : 0;
    for (var s = from; s < seq; s++) applyMsg(state, this.messages[s], s + 1);
    return state;
  };

  /** 画面签名：逐字节/整块两种读法在每个位置必须完全一致（自检用） */
  function signature(state) {
    var s = '';
    for (var i = 0; i < state.execOrder.length; i++) {
      var id = state.execOrder[i];
      var ex = state.execs.get(id);
      s += id + '|' + (ex.pendingClear ? '1' : '0') + '|';
      for (var j = 0; j < ex.outputs.length; j++) {
        var o = ex.outputs[j];
        s += o.id + ',' + o.displayId + ',' + o.seqCreated + ',' + o.seqUpdated +
             ',' + o.updates + ',' + hashStr(o.text) + ';';
      }
      s += '#';
    }
    return s;
  }

  function hashStr(t) {
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return h;
  }

  var API = {
    IopubParser: IopubParser,
    ReplayEngine: ReplayEngine,
    newState: newState,
    cloneState: cloneState,
    applyMsg: applyMsg,
    signature: signature,
    textOf: textOf,
    displayIdOf: displayIdOf,
    NO_PARENT: NO_PARENT
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else global.IopubEngine = API;
})(typeof window !== 'undefined' ? window : globalThis);
