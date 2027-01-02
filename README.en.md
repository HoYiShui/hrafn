![A raven overlooking a mountain ridge and a candlestick chart](docs/assets/hrafn-banner.svg)

# Hrafn

English · [简体中文](README.md)

Hrafn is a personal AI assistant for discretionary trading. In a Telegram topic, you can explain why a pullback caught your attention, schedule a review after the close, and compare your reasoning with later fills. The TypeScript backend keeps conversations, reminders, and trading records in SQLite. It can follow up while your client is closed.

**Order submission is off by default.** General and session topics can read public Hyperliquid mainnet data. [Testnet execution](docs/HL_TESTNET.md) requires explicit configuration and a time-limited grant. To approve individual items, use the buttons on the original proposal or an [authenticated HTTP request](docs/ORDER_PROPOSALS.md#在本机读取和选择). Text replies cannot approve Testnet orders.

On Hyperliquid Testnet, we placed and cancelled a resting order, opened a position and reduced it to zero. An earlier version missed a take-profit fill. In five runs after the fix, four positions closed on a stop-loss and one on a take-profit. Hrafn recorded all ten fills and delivered ten notifications to the original topic. We still need to verify protection sizing after partial fills and alerts when the exchange rejects a child order. [Mainnet subaccount trading](docs/HL_MAINNET.md) requires a separate grant and per-item approval on the original Telegram card. A live run placed and cancelled a resting order, opened a position and closed it with a reduce-only order. Both fills arrived over the account WebSocket and reached the original topic. The public order book recovered automatically after disconnects. Long-term stability and clean shutdown remain unverified. Backpack orders are covered by offline replays. [See the acceptance results](docs/BACKEND_ACCEPTANCE.md#个人内测验收).

## What it does

- **Ongoing conversations.** Discuss the market in General or start a dedicated session for a trading system. Each trading episode retains the rules and reasoning behind it, even as the conversation continues.
- **Market and account data.** Enable [public market data](docs/HL_MARKET.md) to query closed candles and snapshots for BTC, ETH, and SOL. Positions and open orders require separate [read access](docs/READ_ONLY_FACTS.md) and an [account binding](docs/SESSION_BINDINGS.md).
- **Market watches and reviews.** Set a [Watch](docs/SESSION_WATCH.md) for a price crossing or a candle close. Hrafn evaluates simultaneous closes together in each session and can stay silent. With Testnet notifications enabled, verified fills, margin cancellations, and rejected protective orders still generate separate alerts. A deferred proposal only reopens for discussion.
- **Order decisions.** Approve, reject, or defer individual items in an [order proposal](docs/ORDER_PROPOSALS.md). Try the [local simulator](docs/SIMULATED_EXECUTION.md) first and check the results in the original topic.
- **Trading recaps.** One episode can span several markets. Hrafn generates a recap once it verifies that all positions have closed. Ask for the latest recap in the original topic or [compare several episodes](docs/TRADING_EPISODES.md).

## Quick start

Install [mise](https://mise.jdx.dev/getting-started.html) first. The [project configuration](mise.toml) pins Node.js 24.13.1 and pnpm 10.29.2. This replay uses a temporary database and a local simulator. You can run it without a model key, Telegram bot, or exchange account.

```bash
git clone https://github.com/HoYiShui/hrafn.git
cd hrafn
mise trust mise.toml
mise install
mise exec -- pnpm install --frozen-lockfile
mise exec -- .cursor/skills/verify-hrafn/verify episodes
```

The [three-market replay](.cursor/skills/verify-hrafn/features/episodes.md) opens short positions in BTC, ETH, and SOL and closes them in stages. The episode stays open while the SOL position remains. Hrafn generates a recap once all three positions have closed.

Look for `episodes replay_pass=3 skipped=0 cancelled=0 cleanup=ok` and `scratch cleanup=ok` to confirm that all three checks passed and the replay removed its temporary directory.

To investigate a missing reminder, run `mise exec -- .cursor/skills/verify-hrafn/verify inspect`. This [offline walkthrough](.cursor/skills/verify-hrafn/features/inspect.md) distinguishes a condition that never triggered, a deliberate decision to stay silent, and a delivery failure.

Use the [credential CLI](src/cli/README.md#manage-business-credentials) to add a Messages Provider in Core and select a model. For [Magpie](https://github.com/yetone/magpie) on Omarchy, use the local base URL (typically `http://127.0.0.1:3425`) and the complete model ID including the Remote prefix. Magpie can forward over Tailscale to the Mac. Direct HTTPS Providers use the same Adapter.

To send your own messages, [configure the database, tool service, and model authentication](src/bootstrap/README.md). Set up [Telegram](src/adapters/telegram/README.md) or the [CLI](docs/SESSION_CONVERSATION.md#在本机发送一条合成消息), then run `mise exec -- pnpm dev --roles=core,agent`. In an authorized Telegram forum, send a standalone text in a new regular topic to create a Session and start the conversation. General is global. Review proposed changes and tap the buttons on the original card.

## Architecture

```mermaid
flowchart TD
  Clients["Telegram · CLI / HTTP"] <--> Core["core · Intake, permissions and delivery"]
  Core <-->|ToolRuntime + Model Invoker| Agent["agent · Conversations"]
  Core <--> DB[("SQLite · Sessions, reminders and fills")]
  Core -->|Approved simulation| Simulator["Local exchange simulator"]
  Core -->|Time-limited grant and per-item approval| Testnet["Hyperliquid Testnet"]
  Testnet -->|Read-only data| Reconciler
  Core <-->|Messages| Model["Language model"]
  Agent <-->|Checkpoints| DB
  DB <-->|Checks and results| Reconciler["reconciler · Order checks"]
  Simulator -->|Read-only data| Reconciler

  classDef edgeNode fill:#FFF1D6,stroke:#B97727,color:#432E17
  classDef role fill:#142E40,stroke:#528D9A,color:#FFFFFF
  classDef state fill:#D8F2EB,stroke:#358679,color:#133E3A
  class Clients,Model,Simulator,Testnet edgeNode
  class Core,Agent,Reconciler role
  class DB state
```

`core` saves each message in the Inbox before returning a receipt. `agent` resumes from a checkpoint and submits results through restricted tools in `core`. It receives no business credentials. `core` sends Telegram replies through the Outbox. CLI clients can retrieve results by request ID.

If a simulated order submission times out, `reconciler` can look it up by its original identifier even while `core` is offline. It can record what it finds but cannot resubmit the order.

[Architecture](docs/Architecture.md) · [Persistence](docs/PERSISTENCE.md) · [Operations and recovery](ops/README.md) · [Documentation](docs/README.md)

<details>
<summary>Source directory guide</summary>

- Messages and tools · [Bootstrap](src/bootstrap/README.md) · [Adapters](src/adapters/README.md) · [Runtime](src/runtime/README.md) · [Agent](src/agent/README.md) · [ToolRuntime](src/tool_runtime/README.md) · [Delivery](src/delivery/README.md)
- Trading and data · [Trading](src/trading/README.md) · [Watch](src/watch/README.md) · [Context](src/context/README.md) · [Contracts](src/contracts/README.md) · [SQLite](src/store/README.md)

</details>

### Local debugging

Run `mise exec -- pnpm --silent hrafn --help` to see the [CLI commands](src/cli/README.md). After a disconnect, use `receipt` to check whether Hrafn saved the message and `result` to check the reply and delivery status. To inspect a single session, [export a redacted trace](ops/TRACE_EXPORT.md) from a separate backup.

## Development

```bash
mise exec -- pnpm check
```

`check` runs the type checker and the database, bootstrap, CLI, [recovery](tests/recovery/README.md), and [scenario](tests/scenarios/README.md) tests. The [acceptance checklist](docs/BACKEND_ACCEPTANCE.md) tracks real Telegram delivery, exchange integration, and recovery on the target host separately.

<details>
<summary>Test a General conversation</summary>

Run `mise exec -- pnpm test:general` to start separate `core` and `agent` processes with a temporary database and local stand-ins for Messages and Telegram. The [General replay](tests/recovery/README.md#06-general-回放) covers message delivery, downstream failures, and restart recovery.

For a manual test, start a local Messages replay service in a clean environment. Set `REPLAY_PORT` to its listening port. This example generates disposable test credentials.

```bash
export HRAFN_DB_PATH="$(cd "$(mktemp -d)" && pwd -P)/general.sqlite"
export API_PORT=8000 TOOL_RUNTIME_PORT=8001
export API_AUTH_TOKEN="$(openssl rand -hex 32)"
export TOOL_RUNTIME_TOKEN="$(openssl rand -hex 32)"
export CONFIG_AUTH_TOKEN="$(openssl rand -hex 32)"
export HRAFN_CONFIG_DIR="${HRAFN_DB_PATH}.config"
mise exec -- pnpm dev --roles=core,agent
```

In another terminal sharing the same port and both API tokens, [add and select a Provider](src/cli/README.md#select-a-messages-model). Use the loopback URL `http://127.0.0.1:<REPLAY_PORT>`, a disposable key and the model ID `synthetic-messages`. Send a message and reuse the request ID to check the result.

```bash
printf '%s' 'How is the service running?' | mise exec -- pnpm --silent hrafn send --request-id demo-1
mise exec -- pnpm --silent hrafn receipt --request-id demo-1
mise exec -- pnpm --silent hrafn result --request-id demo-1
```

</details>
