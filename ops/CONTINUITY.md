# Service continuity on loopback

The local regressions cover AC-15, AC-20, and the health and model outage portions of W11. They start production role entry points with disposable SQLite databases and loopback services. See the [acceptance criteria](../docs/PRD.md#8-验收场景与真实使用评审) and [W11](../docs/UseCaseAnalysis.md#path-w11).

## Evidence

| Observed behavior | Local regression |
| --- | --- |
| A dropped model connection and two HTTP 503 responses exhaust the retry budget. General sends one pause notice and retains the pending input. An independent CLI invocation reads a newer Telegram poll time. After the model recovers, a new input gets one reply and creates zero order attempts. | [Service continuity](../tests/recovery/service-continuity.test.ts) |
| Core serves authorized health queries, retains the last successful Telegram poll during a stall, and releases both listeners on shutdown. | [Deployment recovery](../tests/recovery/deployment.test.ts) |
| The managed pin can be enabled and disabled. Core cleans up after a delayed receipt. | [Telegram pin lifecycle](../tests/scenarios/core-telegram.test.ts) |
| Core queues one reminder each for an overdue discussion timer and review after restart. A separate run delivers fixed timer and review reminders over loopback with the agent offline and zero order attempts. | [Watch recovery](../tests/scenarios/watch.test.ts) |
| The reconciler resolves the original unknown order with core and agent offline. The simulator records one submission before and after recovery. | [Order recovery](../tests/recovery/deployment-execution.test.ts) |
| A paused Topic input gets one notice across core restart. The next input stays pending until the sender explicitly resolves the first. | [Topic recovery](../tests/recovery/session-conversation.test.ts) |

Nine targeted cases passed in each of five runs. The service continuity case took 3.68 seconds at the median, with a range of 3.64 to 4.04 seconds.

## Replay the model outage and client reconnect

From the repository root on macOS, use the Node.js version pinned by `mise` and installed test dependencies. Run the test with an empty environment and loopback access.

```sh
node_path=$(MISE_OFFLINE=1 mise which node)
sandbox-exec -p '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))' \
	/usr/bin/env -i PATH="$PATH" "$node_path" --disable-warning=ExperimentalWarning --import tsx --test \
	tests/recovery/service-continuity.test.ts
```

## Limits

Each CLI invocation uses a new process and HTTP connection. The health API reports the last successful Telegram poll for the running core. On restart, the field starts at `null` until a poll succeeds. The managed pin points to the authenticated health query. Full backend downtime stops health queries, and monitoring and notification during that downtime remain outside the service guarantee. Desktop, real providers, live trades, production deployment, and power-loss durability remain outside this local run.
