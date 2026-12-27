# Personal 原话检索复验

Core 在私有 HTTP `POST /v1/messages?scope=general` 首轮准备模型请求时，按当前用户和来源授权读取本人原话与个人记忆。字面检索保留整段关键词和标的，并从中文问题中提取词语。模型可引用 `personal_memory.records` 中的原话，即使该主题没有可读的个人笔记。

Desktop 个人助手的 Recall 通过 `GET /v1/personal/recall?q=...` 检索字面和语义命中，用返回的 `source_path` 打开全文。纯语义命中显示得分最高的已授权原文片段。字面命中仍可按查询定位。用户原话与引用它的笔记分别校验授权。已撤权来源会让依赖它的整条笔记失效，其他仍获授权的原话可以独立命中。本人在活跃 TradingSession 的私有 Desktop 原话可按现有授权检索，论坛来源受当前配对、发送者和 Topic 限制。

General 模型读取 Core 在首轮注入的检索结果。`search_context` 是 TradingSession 内部工具，限于本会话。Telegram 发问不会启动 Personal 首轮检索。`GET /v1/personal/memory?q=...` 和 Recall 的字面查询接收原文片段。

## 在 Linux 或 macOS 上隔离复验

使用本地已有的 BAAI/bge-m3 ONNX 导出，目录内需要 `tokenizer.json`、`model.onnx` 及其外部权重，输出名为 `sentence_embedding`。下列命令使用 Python 3.12 和 uv 在独立环境解析运行依赖，脚本只读取指定目录的模型权重。测试使用临时库和模拟 Telegram 配置。

在仓库目录的第一个终端把 `BGE_ONNX` 指向本机模型目录，再运行

```sh
export RECALL_DIR="$(mktemp -d)"
printf '%s\n' "$RECALL_DIR/bge"
uv run --no-project --python 3.12 --with onnxruntime==1.32.0 --with tokenizers==0.22.2 python ops/personal_embeddings.py "$BGE_ONNX" "$RECALL_DIR/bge"
```

第二个终端将 `SOCKET` 设为上一步打印的绝对路径。在 Omarchy 上也可直接将 `SOCKET` 指向已配置的同用户私有语义服务。以下测试只向它发送合成复盘样本并读取分数。每次测试另起临时库、Core 和 Agent，捕获实际首轮模型请求，最终答复由测试端点生成。一次运行一个复验，避免共享服务上的请求抢占评分预算。

```sh
test -S "$SOCKET" && TEST_PERSONAL_EMBEDDING_SOCKET="$SOCKET" mise exec -- node --import tsx --test tests/scenarios/personal-memory.test.ts
env -u TEST_PERSONAL_EMBEDDING_SOCKET mise exec -- node --import tsx --test tests/scenarios/personal-memory.test.ts
```

测试分别在两个 TradingSession 发送「开仓比计划早了十分钟」和一篇长复盘，复盘在第 960 个 UTF-16 单元之后才出现「本次按计划准时开仓，没有抢跑」。两条来源与问题「我常提前入场吗？」没有共同字符。测试核对 Recall 与 General 请求的原句、`partial`、`event_ref` 和 `session_ref`，并通过 `source_path` 回查全文。缺少真实评分时，测试覆盖全部未评分和仅尾段评分两种协议响应。

在 macOS 上可运行真实 Desktop 窗口回放。回放检查 Recall 面板收到并显示原句、点击打开全文，以及通过测试配置接口撤回论坛绑定后清除全文、命中和依赖该反例的笔记。

```sh
(cd desktop && cargo build --locked --example window --features replay-gpu,progress-replay)
TEST_PERSONAL_EMBEDDING_SOCKET="$SOCKET" mise exec -- node --import tsx --test desktop/scripts/replay-recall.ts
HRAFN_REPLAY_PARTIAL=1 mise exec -- node --import tsx --test desktop/scripts/replay-recall.ts
```

以下定向测试覆盖批次卡住时的部分评分、按输入顺序返回分数、HTTP 召回的字面命中、断线、候选限额和在途授权复核。

```sh
uv run --no-project --python 3.12 --with onnxruntime==1.32.0 --with tokenizers==0.22.2 python -B -m unittest -v ops.test_personal_embeddings
mise exec -- node --import tsx --test tests/scenarios/personal-recall.test.ts
```

## 用真实回放文本测量评分延迟

从仓库目录对同一个私有套接字运行。`probe` 依次给出反例、支持例和长复盘开头的分数。`overload` 发送 128 个候选，其中 125 个是不同的长片段。`scored` 统计已评分候选的个数，`ms` 是从连接到收到完整响应的时间。

```sh
SOCKET="$SOCKET" mise exec -- node --import tsx --input-type=module <<'JS'
import { createConnection } from 'node:net';
import { entry_query, entry_exception, entry_recap } from './tests/scenarios/recall-fixture.ts';

const head = entry_recap.slice(0, 480);
const probe = [entry_exception, '开仓比计划早了十分钟', head];
const overload = [...probe, ...Array.from({ length: 125 }, (_, i) => `${i} ${head.slice(0, 470)}`)];

async function measure(texts) {
  const start = performance.now();
  const socket = createConnection({ path: process.env.SOCKET, signal: AbortSignal.timeout(10000) });
  socket.end(JSON.stringify([entry_query, ...texts]) + '\n');
  let reply = '';
  for await (const chunk of socket.setEncoding('utf8')) reply += chunk;
  const ms = performance.now() - start;
  const scores = JSON.parse(reply);
  if (scores.length !== texts.length) throw new Error('score count mismatch');
  return { ms: Math.round(ms), scored: scores.filter(score => score !== null).length,
    total: texts.length, probe_scores: scores.slice(0, probe.length),
    under_2200_ms: ms < 2200, under_2800_ms: ms < 2800 };
}

console.log('first probe', await measure(probe));
console.log('repeat probe', await measure(probe));
console.log('overload', await measure(overload));
JS
```

测试结束后用 Ctrl-C 停止服务，再用 `rmdir "$RECALL_DIR"` 清理空目录。

### 复测冷启动与重复请求

向量服务使用最多 4 个推理线程。同一进程对完全相同的文本复用已完成的归一化向量，最多 256 个，每个自计算完成起有效 60 秒，命中不会续期。进程只缓存文本的 SHA-256 和向量，内存中的向量仍可能包含敏感信息。仅在本人的私有服务内使用，退出后清空。每次仍按当前请求的候选重新计算相似度，不复用来源、会话权限或排名。超时、非有限值及零向量不进入缓存。

测量冷启动时，先启动新的隔离服务，再直接运行上方命令。两次 `probe` 分别记录首次与缓存命中的耗时。过载结果应结合评分个数解读。可改变查询、删除候选、换序或在 60 秒后重试，核对分数与原有位置的对应关系以及未评分位置的 `null`。

## 接入与边界

- 开发实例只给 Core 进程配置 `HRAFN_PERSONAL_EMBEDDING_SOCKET`，指向同一用户、0700 目录中的私有套接字。Agent 和向量服务不需要此变量。服务只接收问题和授权文本，返回按输入顺序的余弦相似度，无持久化索引。Core 在排序后、模型调用和工具执行时核验来源。未配置、权限不符、超时或响应失效时使用原有字面检索。
- 语义池保留最近 96 条可读本人消息和最近 32 条当前可读记忆。同一批最多 128 个候选文本。长消息拆成至多 480 个 UTF-16 单元的原文片段，每条先保留尾段，其余片段轮流填入剩余名额。同一原文的多个语义命中只展示一次。服务保留每项最多 512 个 token，优先给问题和较短候选推理，并限制同批的填充量。1.8 秒预算耗尽时返回已完成的批次，未评分的位置以 `null` 表示。服务同时只执行一批推理，超时会请求取消当前批次。Core 的 HTTP 召回与首轮上下文的等候上限分别为 2200 和 2800 毫秒。
- 阈值仍为 0.56，字面命中单独计算。`coverage.scoring` 以授权复核后的候选文本为单位，`complete` 表示该批全部收到分数。若消息、记忆或片段因上限被省略，`candidate_limit` 和 `more` 仍会标记覆盖不全。部分评分时标记 `partial` 和 `more`，全无有效评分时标记 `unavailable` 并返回字面命中。实际结果分页由 `more_matches` 标记。首轮上下文每类最多展示 6 项。检索样本不能充当成交统计分母。
- 使用带认证的 `GET /v1/personal/memory/source?event_ref=<uuid>` 核验完整本人原话。已撤权和不存在的引用均返回 404。`POST /v1/personal/memory` 用 `replace`、`expected_revision` 和当前 `record_ref` 更正归因。省略来源、反例及 `expires_at_ms` 会继承原值，显式 `null` 可清除到期时间。修订和删除追加新记录，原始消息独立保留。自然语言纠正不会自动写入持久记忆。
