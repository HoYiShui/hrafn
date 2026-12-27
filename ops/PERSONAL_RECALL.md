# Personal 原话检索复验

Core 在私有 HTTP `POST /v1/messages?scope=general` 首轮准备模型请求时，按当前用户和来源授权读取本人原话与个人记忆。字面检索保留整段关键词和标的，并从中文问题中提取词语。模型可引用 `personal_memory.records` 中的原话，即使该主题没有可读的个人笔记。

Desktop 个人助手的 Recall 通过 `GET /v1/personal/recall?q=...` 按原话关键词检索，用返回的 `source_path` 打开全文。用户原话与引用它的笔记分别校验授权。已撤权来源会让依赖它的整条笔记失效，其他仍获授权的原话可以独立命中。本人在活跃 TradingSession 的私有 Desktop 原话可按现有授权检索，论坛来源受当前配对、发送者和 Topic 限制。

General 模型读取 Core 在首轮注入的检索结果。`search_context` 是 TradingSession 内部工具，限于本会话。Telegram 发问不会启动 Personal 首轮检索。`GET /v1/personal/memory?q=...` 和 Recall 的字面查询接收原文片段。

## 在 Linux 或 macOS 上隔离复验

使用本地已有的 BAAI/bge-m3 ONNX 导出，目录内需要 `tokenizer.json`、`model.onnx` 及其外部权重，输出名为 `sentence_embedding`。下列命令使用已有的 Python 3.12、uv 离线缓存和项目依赖。若依赖尚未准备好，先在独立环境安装 `onnxruntime==1.32.0`、`numpy`、`tokenizers==0.22.2`。脚本不下载权重。不要使用正式库或正式 Telegram 配置。

在仓库目录的第一个终端把 `BGE_ONNX` 指向本机模型目录，再运行

```sh
export RECALL_DIR="$(mktemp -d)"
printf '%s\n' "$RECALL_DIR/bge"
uv run --offline --no-project --python 3.12 --with onnxruntime==1.32.0 --with tokenizers==0.22.2 python ops/personal_embeddings.py "$BGE_ONNX" "$RECALL_DIR/bge"
```

第二个终端将 `SOCKET` 设为上一步打印的绝对路径，等待套接字就绪。测试会新建临时库，使用模拟 Telegram 及模拟最终答复，实际执行 Core、Agent 和本地向量推理。

```sh
test -S "$SOCKET" && TEST_PERSONAL_EMBEDDING_SOCKET="$SOCKET" mise exec -- node --import tsx --test tests/scenarios/personal-memory.test.ts
env -u TEST_PERSONAL_EMBEDDING_SOCKET mise exec -- node --import tsx --test tests/scenarios/personal-memory.test.ts
```

测试分别在两个 TradingSession 发送「开仓比计划早了十分钟」和「本次按计划准时开仓，没有抢跑」，然后在 Personal 问「我常提前入场吗？」。两条原话与问题没有共同字符。启用时检查模型请求的 `personal_memory.retrieval` 为 `literal_and_sentence_embedding`，两条原文的 `event_ref`、`session_ref` 和全文都要匹配。关闭时检查 `literal` 和这两条原话均未命中。

以下定向测试覆盖批次卡住时的部分评分、按输入顺序返回分数、HTTP 召回的字面命中和授权复核。

```sh
uv run --offline --no-project --python 3.12 --with onnxruntime==1.32.0 --with tokenizers==0.22.2 python -B -m unittest -v ops.test_personal_embeddings
mise exec -- node --import tsx --test tests/scenarios/personal-recall.test.ts
```

## 用真实回放文本测量评分延迟

从仓库目录对同一个私有套接字运行。直接读取 `desktop/scripts/replay-recall.ts` 的问题、原话、反例和记忆，原话按 Core 的 480 个 UTF-16 单元截取。先热身两次，然后每组测五次从连接到收到完整响应的耗时。全长和过载组重复使用同一段原话，候选数分别为 3 和 128。`scored` 统计实际分数的个数，`short` 列出两条短候选中该组包含的分数。

```sh
SOCKET="$SOCKET" mise exec -- node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { runInNewContext } from 'node:vm';

const replay = readFileSync('desktop/scripts/replay-recall.ts', 'utf8');
const declarations = replay.match(/^const (?:query|original|exception) = .*;$/gm);
const { query, original, exception } = runInNewContext(`${declarations.join('\n')}\n({ query, original, exception })`);
const note = replay.match(/text: "([^"]+)", source_refs: \[own\.event\]/)[1];
const long = original.slice(0, 480).toWellFormed();
const cases = {
  single_short: [exception],
  mixed: [long, exception, note],
  all_long: Array(3).fill(long),
  overload: [...Array(125).fill(long), exception, note, long],
};

async function measure(texts) {
  const start = performance.now();
  const socket = createConnection({ path: process.env.SOCKET, signal: AbortSignal.timeout(10000) });
  socket.end(JSON.stringify([query, ...texts]) + '\n');
  let reply = '';
  for await (const chunk of socket.setEncoding('utf8')) reply += chunk;
  const ms = performance.now() - start;
  const scores = JSON.parse(reply);
  if (scores.length !== texts.length) throw new Error('score count mismatch');
  return { ms: Math.round(ms), scored: scores.filter(score => score !== null).length,
    total: texts.length, short: scores.filter((_, i) => texts[i] !== long),
    under_2200_ms: ms < 2200, under_2800_ms: ms < 2800 };
}

await measure(cases.single_short);
await measure(cases.mixed);
for (let run = 1; run <= 5; run++) {
  for (const [name, texts] of Object.entries(cases)) console.log(run, name, await measure(texts));
}
JS
```

测试结束后用 Ctrl-C 停止服务，再用 `rmdir "$RECALL_DIR"` 清理空目录。

### 复测冷启动与重复请求

向量服务使用最多 4 个推理线程。同一进程对完全相同的文本复用已完成的归一化向量，最多 256 个，每个自计算完成起有效 60 秒，命中不会续期。进程只缓存文本的 SHA-256 和向量，内存中的向量仍可能包含敏感信息。仅在本人的私有服务内使用，退出后清空。每次仍按当前请求的候选重新计算相似度，不复用来源、会话权限或排名。超时、非有限值及零向量不进入缓存。

要测首次请求，重启隔离服务后直接发送一组样本，分别记录第一条和后续请求。上方热身后的结果只能说明重复查询的耗时。重复 125 次相同文本可以检验去重和返回次序，不能代表 125 条独立原话的性能。分别测试改变查询、删除部分候选、换序和超过 60 秒后再次读取，确认未评分的候选仍标为 `null`。

## 接入与边界

- 开发实例只给 Core 进程配置 `HRAFN_PERSONAL_EMBEDDING_SOCKET`，指向同一用户、0700 目录中的私有套接字。Agent 和向量服务不需要此变量。服务只接收问题和授权文本，返回按输入顺序的余弦相似度，无持久化索引。Core 在排序后、模型调用和工具执行时核验来源。未配置、权限不符、超时或响应失效时使用原有字面检索。
- 候选包括最近 96 条可读本人消息的开头 480 个 UTF-16 单元，以及最近 32 条当前记忆中仍可读的记忆。服务保留每项最多 512 个 token，优先给问题和较短候选推理，并限制同批的填充量。1.8 秒预算耗尽时返回已完成的批次，未评分的位置以 `null` 表示。服务同时只执行一批推理，超时会请求取消当前批次。Core 的 HTTP 召回与首轮上下文的等候上限分别为 2200 和 2800 毫秒。
- 分数低于 0.56 的候选不通过向量路径加入。阈值是检索启发值，字面命中单独计算。返回部分分数时，`more` 标记检索覆盖不完整，也用于候选范围或结果超限。全部为 `null` 时 Core 使用字面检索。首轮上下文每类最多展示 6 项。检索样本不能充当成交统计分母。
- 使用带认证的 `GET /v1/personal/memory/source?event_ref=<uuid>` 核验完整本人原话。已撤权和不存在的引用均返回 404。`POST /v1/personal/memory` 用 `replace`、`expected_revision` 和当前 `record_ref` 更正归因。省略来源、反例及 `expires_at_ms` 会继承原值，显式 `null` 可清除到期时间。修订和删除追加新记录，原始消息独立保留。自然语言纠正不会自动写入持久记忆。
