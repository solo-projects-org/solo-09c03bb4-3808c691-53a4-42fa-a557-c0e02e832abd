# Jupyter IOPub 录包回放

在网页中打开 Jupyter IOPub 录包（UTF-8 JSON 数组），流式解析上万条消息，
按序号回看任意历史位置时各次单元执行的 `text/plain` 输出画面。

## 启动

```bash
docker compose up --build
# 打开 http://localhost:8080
```

也可以直接用任意静态文件服务托管 `web/` 目录（注意 `sample/` 需与页面同级），
例如：`python3 -m http.server 8080`（在仓库根目录执行，页面为 `/web/`）。

## 使用

- **打开录包文件…**：选择本地 JSON 录包（或直接把文件拖进页面）。文件通过
  `ReadableStream` 边读边解析，解析出的完整消息立即可以回看，不必等整个文件读完。
- **加载示例 / 截断示例 / 大型示例**：内置演示录包（见 `tools/gen_sample.py`），
  分别覆盖完整语义、断尾提示、上万条消息的流式加载与回看。
- **位置控制**：拖动滑块、输入序号、点击右侧消息列表，或用 ←/→/Home/End 键，
  即可查看“已应用前 N 条消息”时的画面。查看旧位置时新到的消息只扩展可回看范围；
  点击 **回到最新**（或把滑块拖到头）恢复跟随。
- **逐字节/整块一致性自检**：用“整块读入”与“逐字节读入”两种方式重新解析当前录包，
  逐位置比对画面签名，并同当前页面加载结果对照。

## 回放语义

- 按 `parent_header.msg_id` 区分单元执行，输出按执行分组展示。
- 只回放 `text/plain`：
  - `display_data`：新增一条输出（无 `text/plain` 时不产生可见输出，但仍算“新增输出”）；
  - `update_display_data`：更新**所有仍可见**的同 `display_id` 输出（不限于同一次执行）；
  - `clear_output`：立即清空该次执行的输出；`wait=true` 时先挂起，等**该次执行**
    新增输出到达时才清掉旧内容；
  - 其余消息（`stream`、`execute_result`、`status`…）只占序号，不改变画面。
- 每条输出标注创建序号、更新次数与最后更新序号、`display_id`，方便查清
  “当时哪些输出还在、哪些跟着变了”。
- 录包断尾或 JSON 格式错误时给出提示，已成功解析的完整消息不受影响，仍可回看。

## 目录结构

```
web/engine.js   流式 JSON 数组解析器 + 回放引擎（纯逻辑，浏览器/Node 通用）
web/app.js      页面逻辑（加载、渲染、位置控制、自检）
web/index.html  页面
sample/         演示录包（由 tools/gen_sample.py 生成）
test/           引擎单元测试（Node）
Dockerfile / docker-compose.yml / nginx.conf   部署
```

## 开发

```bash
node test/engine.test.js     # 引擎单元测试（含逐字节/整块全位置一致性）
python3 tools/gen_sample.py  # 重新生成演示录包
```
