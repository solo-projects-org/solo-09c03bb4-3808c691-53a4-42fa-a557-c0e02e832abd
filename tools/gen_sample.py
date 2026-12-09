#!/usr/bin/env python3
"""生成用于演示的 Jupyter IOPub 录包（UTF-8 JSON 数组）。

用法: python3 tools/gen_sample.py
产物:
  sample/iopub_sample.json     完整录包，覆盖各种消息语义
  sample/iopub_truncated.json  同一份录包在消息中途被截断（模拟训练中断写盘）
  sample/iopub_large.json      上万条消息的大型录包（模拟长训练）
"""
import json
import os
import random

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sample")

_counter = [0]


def mid():
    _counter[0] += 1
    return "msg-%04x" % _counter[0]


def msg(msg_type, parent, content):
    return {
        "header": {"msg_id": mid(), "msg_type": msg_type, "username": "kernel", "version": "5.3"},
        "parent_header": ({"msg_id": parent, "msg_type": "execute_request"} if parent else {}),
        "metadata": {},
        "content": content,
    }


def stream(parent, text, name="stdout"):
    return msg("stream", parent, {"name": name, "text": text})


def display(parent, text=None, display_id=None, extra_mime=None):
    data = {}
    if text is not None:
        data["text/plain"] = text
    if extra_mime:
        data.update(extra_mime)
    content = {"data": data, "metadata": {}}
    if display_id is not None:
        content["transient"] = {"display_id": display_id}
    return msg("display_data", parent, content)


def update(parent, display_id, text):
    return msg("update_display_data", parent,
               {"data": {"text/plain": text}, "metadata": {}, "transient": {"display_id": display_id}})


def clear(parent, wait=False):
    return msg("clear_output", parent, {"wait": True} if wait else {})


def status(parent, state):
    return msg("status", parent, {"execution_state": state})


def execute_input(parent, code, n):
    return msg("execute_input", parent, {"code": code, "execution_count": n})


def execute_result(parent, text, n):
    return msg("execute_result", parent,
               {"data": {"text/plain": text}, "metadata": {}, "execution_count": n})


def build_sample():
    m = []
    # ---- 第 1 次执行：训练循环，display_id 进度条 + wait 清屏 ----
    cell1 = mid()
    m.append(status(cell1, "busy"))
    m.append(execute_input(cell1, "train(epochs=3)", 1))
    m.append(stream(cell1, "加载数据集 ...\n"))
    m.append(stream(cell1, "共 12000 个样本\n"))
    m.append(display(cell1, "初始权重 std=0.02"))
    for epoch in range(1, 4):
        m.append(display(cell1, "epoch %d/3  loss=---" % epoch, display_id="train-progress")
                 if epoch == 1 else
                 update(cell1, "train-progress",
                        "epoch %d/3  loss=%.4f" % (epoch, 0.9 / epoch)))
        m.append(stream(cell1, "  epoch %d 完成\n" % epoch))
    m.append(clear(cell1, wait=True))          # wait=true：等新增输出再清旧内容
    m.append(update(cell1, "train-progress", "epoch 3/3  loss=0.3000 (最终)"))  # 清屏前旧内容仍在
    m.append(display(cell1, "训练完成：最佳 loss=0.3000\n模型已保存到 ckpt/best.bin"))
    m.append(execute_result(cell1, "TrainResult(loss=0.3000)", 1))
    m.append(status(cell1, "idle"))

    # ---- 第 2 次执行：同一 display_id 两个输出，update 同时更新 ----
    cell2 = mid()
    m.append(status(cell2, "busy"))
    m.append(execute_input(cell2, "plot(train); plot(valid)", 2))
    m.append(display(cell2, "[训练曲线] 数据加载中 ...", display_id="curve"))
    m.append(display(cell2, "[验证曲线] 数据加载中 ...", display_id="curve",
                     extra_mime={"image/png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="}))
    m.append(display(cell2, "图注：蓝=训练 橙=验证"))   # 无 display_id，不受 update 影响
    m.append(update(cell2, "curve", "[曲线] 已渲染 (3000 点)"))
    m.append(status(cell2, "idle"))

    # ---- 第 3 次执行：立即清屏 ----
    cell3 = mid()
    m.append(status(cell3, "busy"))
    m.append(execute_input(cell3, "preview()", 3))
    m.append(display(cell3, "临时预览：这部分马上会被清掉"))
    m.append(clear(cell3))                     # 立即清屏
    m.append(stream(cell3, "（清屏后只剩流式日志，流式消息只占序号）\n"))
    m.append(status(cell3, "idle"))

    # ---- 第 4 次执行：wait 清屏后先来的是纯图片输出（无 text/plain） ----
    cell4 = mid()
    m.append(status(cell4, "busy"))
    m.append(execute_input(cell4, "show_png()", 4))
    m.append(display(cell4, "旧的文字说明"))
    m.append(clear(cell4, wait=True))
    m.append(display(cell4, None,              # 纯图片：触发清屏，但本身不可回放
                     extra_mime={"image/png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="}))
    m.append(display(cell4, "图片已更新（文字说明）"))
    m.append(status(cell4, "idle"))

    # ---- 第 5 次执行：报错 + 等待中的 wait 清屏永远不会触发 ----
    cell5 = mid()
    m.append(status(cell5, "busy"))
    m.append(execute_input(cell5, "boom()", 5))
    m.append(display(cell5, "中间结果：epoch 1 快照"))
    m.append(clear(cell5, wait=True))          # 之后没有新增输出 → 旧内容保留
    m.append(msg("error", cell5, {"ename": "RuntimeError", "evalue": "CUDA OOM",
                                  "traceback": ["Traceback ...", "RuntimeError: CUDA OOM"]}))
    m.append(status(cell5, "idle"))
    return m


def build_large(seed=20261209):
    rnd = random.Random(seed)
    m = []
    cell = mid()
    m.append(status(cell, "busy"))
    m.append(execute_input(cell, "train(epochs=30, batches=400)", 1))
    m.append(display(cell, "进度初始化", display_id="prog"))
    seq_texts = 0
    for epoch in range(1, 31):
        for batch in range(1, 401):
            # 大量流式日志：只占序号
            m.append(stream(cell, "e%d b%d loss=%.4f\n" % (epoch, batch, rnd.random())))
            if batch % 50 == 0:
                seq_texts += 1
                m.append(update(cell, "prog", "epoch %d/30 · batch %d/400 · 已生成 %d 条文本输出"
                                % (epoch, batch, seq_texts)))
            if batch % 100 == 0:
                m.append(display(cell, "checkpoint: e%d b%d" % (epoch, batch),
                                 display_id="ckpt-%d" % batch))
        if epoch % 6 == 0:
            m.append(clear(cell, wait=True))
            m.append(display(cell, "==== 已完成 %d/30 epoch，旧日志已清理 ====" % epoch))
    m.append(display(cell, "训练结束"))
    m.append(status(cell, "idle"))
    return m


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    sample = build_sample()
    raw = json.dumps(sample, ensure_ascii=False, indent=1).encode("utf-8")
    with open(os.path.join(OUT_DIR, "iopub_sample.json"), "wb") as f:
        f.write(raw)
    # 在 2/3 处截断（几乎必然落在某条消息中途）
    cut = len(raw) * 2 // 3
    with open(os.path.join(OUT_DIR, "iopub_truncated.json"), "wb") as f:
        f.write(raw[:cut])
    large = build_large()
    with open(os.path.join(OUT_DIR, "iopub_large.json"), "w", encoding="utf-8") as f:
        json.dump(large, f, ensure_ascii=False)
    print("sample: %d 条消息, %d 字节" % (len(sample), len(raw)))
    print("truncated: 截断于 %d 字节" % cut)
    print("large: %d 条消息" % len(large))


if __name__ == "__main__":
    main()
