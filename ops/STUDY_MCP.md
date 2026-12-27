# 接入 Hrafn 研究 MCP

[服务](study_mcp.py) 使用官方 Python MCP SDK，通过 stdio 协商协议并提供工具。只向 `127.0.0.1` 的现有授权 HTTP Core 发 GET，无代理、重定向、数据库访问、模型生成或交易接口。工具选择、分页与批量示例见 [研究 Skill](hrafn-research/SKILL.md)。以下命令从 `.local/ac-build` 执行。

## Alma 等客户端手动接入

1. 在不含个人数据和凭据的环境预装免费 SDK。以下命令使用 uv 的独立缓存，无需修改仓库依赖。

   ```sh
   uv run --no-project --with mcp==1.30.0 python -B -c 'import mcp, jsonschema'
   command -v uv
   realpath ops/study_mcp.py
   ```

2. 选择 stdio，服务名建议 `hrafn-research`。将下方两个绝对路径替换为上面命令的输出。客户端如果分别接收命令和参数，逐项填写即可。也可以直接用已安装该 SDK 的 Python 解释器，参数只保留 `-B` 和脚本绝对路径。

   ```json
   {
     "command": "/absolute/path/to/uv",
     "args": ["run", "--offline", "--no-project", "--with", "mcp==1.30.0", "python", "-B", "/absolute/path/to/ops/study_mcp.py"]
   }
   ```

3. 让服务进程通过客户端的安全环境注入或父进程继承 `API_PORT` 和 `API_AUTH_TOKEN`。GUI 启动的进程可能没有终端环境。令牌不要写入配置、命令、聊天、日志或 Skill。可选 `HRAFN_STUDY_EXPORT_DIR` 指向受信任的本机私有目录，默认 `~/Hrafn-studies`。结果会交给调用方，处理个人数据时请使用不会外发数据的客户端与模型。服务不安装 Skill，不写客户端配置。
4. 确认 `initialize` 和 `tools/list` 后，先以 `tools/call` 调用 `list_sessions` 验证 Core 授权。列出工具本身无需 Core。研究导出仅接受指定版本，先由 [现有证据工具](study_evidence.py) 复算，再发布新目录。MCP 无法连接但 HTTP 仍授权时，可使用 [CLI 导出与复核](STUDY_EVIDENCE.md)。

## 独立重放

```sh
mise exec -- uv run --offline --no-project --with mcp==1.30.0 node --import tsx --test ops/study-mcp.test.mjs
(cd ops && python3 -B -m unittest test_study_evidence test_study_agent)
```

[隔离启动器](study-mcp.test.mjs) 复用仓库 Core fixture，创建临时 HOME、配置目录、SQLite、随机端口和仅进程持有的随机令牌。通过真实会话和工具操作写入合成回复与离线 K 线，启动 `--roles=core`。[官方 SDK 客户端](study_mcp_client.py) 由启动器运行，无需提供现有 Core 凭据。它通过 stdio 访问工具，归档由启动器在隔离库执行。测试退出时清理临时目录。无需启动 Agent、外部行情、Omarchy 或 Alma。

### 本次实测记录

Node 24.13.1，Python 3.13.12，mcp 1.30.0。下列为本次隔离运行保留的非敏感输出。时间戳位数和数据量变化可能影响字符数与页数。

```text
initialize 2025-11-25, tools/list 11
batch_read today / HTTP 404 / review / raw, export + recursion + POST blocked
3 pages reconstructed (20929 chars), JSON + CSV + Markdown verified
text fallback equals structuredContent, standalone CLI export byte-identical
offline Core: core_unavailable, no local file fallback
revoked: old cursor / study / export HTTP 404, empty list, no extra files
wrong token: HTTP 401
missing token: missing_core_environment
✔ official MCP client → stdio → isolated HTTP Core
```

客户端还核对了会话检索、原始消息、业务历史、研究版本、空分析、摘要不符拒读、导出权限和独立复算。隔离库订单尝试数为 0。研究证据与 Agent 回归共 12 项通过。以上覆盖本机隔离 Core 和官方客户端，未在用户的 Alma 配置或真实 Omarchy 上执行。
