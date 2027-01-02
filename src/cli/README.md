# Hrafn debug CLI

Run these commands from the repository root.

```sh
mise exec -- pnpm --silent hrafn --help
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite --scope general-scope --limit 5
mise exec -- pnpm --silent hrafn inspect --execution --db ./fixture.sqlite
```

## Send and recover a loopback receipt

Set `API_AUTH_TOKEN` in the environment that runs core and the client. Set `API_PORT` in both environments if you use a port other than `8000`. Start core from the repository root with an isolated database.

```sh
export HRAFN_DB_PATH="$(mktemp -d)/hrafn.sqlite"
export API_AUTH_TOKEN="$(mise exec -- node -p 'require("node:crypto").randomUUID()')"
mise exec -- pnpm start:core
```

Run the client with the same environment values. `send` reads UTF-8 text from stdin. The client prints a receipt without the message text. Keep the request ID and scope when reconnecting or retrying.

```sh
printf '%s' 'synthetic example' | mise exec -- pnpm --silent hrafn send --request-id demo-1
mise exec -- pnpm --silent hrafn receipt --request-id demo-1
mise exec -- pnpm --silent hrafn health
```

For a [Session conversation](../../docs/SESSION_CONVERSATION.md#在本机发送一条合成消息), pass `--scope "session:$sid"` to `send`, `receipt`, and `result`. Set `sid` to the `session_ref` returned by `session new`. For a Telegram message or button click, use its own `--request-id=<chat_id>:<update_id>` and `--telegram-user <user_id>`. The Telegram message ID differs from the original update ID. A follow-up question has its own ID. If a previous poller consumed the update without storing it, changing the route cannot recover it. Send a fresh standalone message after checking for an existing receipt.

`send` and `receipt` confirm storage. Until the agent includes the Session input in a Run, `result` can return `NOT_FOUND` even with a valid receipt. Check the scope and sender, then repeat `result` with the same ID. If processing fails, read `notice` before taking action. [Recover a failed input or answer a clarification](../../docs/SESSION_CONVERSATION.md#处理被拒绝的确认)

With core alone, use `mise exec -- pnpm --silent hrafn result --scope "session:$sid" --request-id confirm-bind` to read the confirmation in the [binding guide](../../docs/SESSION_BINDINGS.md#分别确认系统和绑定).

With [core and agent running](../bootstrap/README.md), run `mise exec -- pnpm --silent hrafn result --request-id demo-1` to read the General reply. Use `result --request-id=-111:13 --telegram-user 42` for a Telegram update. The command prints `pending`, `failed`, `no_reply`, or `reply` in `state`. A `reply` includes the text and delivery status. HTTP `available` means the reply is ready to read. Telegram `sent` means core recorded a successful send. Keep result output private.

Use `health-pin --request-id change-1 --revision 1 --enabled false` to disable the configured Telegram pin. Read the current revision with `health` before making a new choice. To configure a target for the first time, use `--revision 0 --chat-id=<id>` and optionally `--topic-id <id>`. Use the revision in the returned receipt for the next change.

| Exit | API client result |
| --- | --- |
| `0` | Success or help |
| `2` | `INVALID_ARGUMENTS`, `INVALID_QUERY`, or `INVALID_CURSOR` |
| `7` | `API_CONFIG` |
| `8` | `UNAUTHORIZED` |
| `9` | `NOT_FOUND` |
| `10` | `IDEMPOTENCY_CONFLICT`, `REVISION_CONFLICT`, `SESSION_ARCHIVED`, or `ACCOUNT_IDENTITY_CONFLICT` |
| `11` | `API_UNAVAILABLE`, including an unknown outcome after a timeout |
| `12` | `RESPONSE_TOO_LARGE` or `SESSION_HISTORY_ITEM_TOO_LARGE` |

## Manage preferences

Set `CONFIG_AUTH_TOKEN` in the core and CLI environments. The preferences command uses that credential on the existing `127.0.0.1` listener at `API_PORT` (default `8000`). The management credential must differ from `API_AUTH_TOKEN` and `TOOL_RUNTIME_TOKEN`. Leaving it unset disables management. Core can serve preferences with only the management credential configured.

Run `preferences global` or `preferences "session:$sid"`, where `sid` is the `session_ref` of an active Session. The JSON includes the scope's write `version`, the `global_version`, and its `explicit` values (`null` means inherit). Each `effective` value includes its `source` (`session`, `global`, or `default`) and `source_version`. Built-in defaults use source version `0`. Set `auto` or a language tag for language and use a named IANA time zone such as `Europe/Paris` for timezone. The management read reports `auto` and `Asia/Shanghai` as built-in defaults.

The examples assume version `0` for each scope before its first write.

```sh
mise exec -- pnpm --silent hrafn preferences global
mise exec -- pnpm --silent hrafn preferences global set language fr-FR --expected-version 0 --request-id pref-1 --confirm
mise exec -- pnpm --silent hrafn preferences "session:$sid" set timezone Europe/Paris --expected-version 0 --request-id pref-2 --confirm
mise exec -- pnpm --silent hrafn preferences "session:$sid" clear timezone --expected-version 1 --request-id pref-3 --confirm
```

`set` records one explicit value. `clear` resumes inheritance from global for a Session and from the built-in default for global. Each accepted write advances the selected scope's version, even when its explicit value is already the requested value. Global updates can change a Session's inherited values while its write version stays the same. The write response is a receipt with the applied version. Read again for current effective values.

Use a new request ID for each new write across both scopes. Following an unknown outcome, repeat the same scope, action, value, expected version, and request ID to recover the original receipt. Reusing an applied ID for a different write yields `IDEMPOTENCY_CONFLICT`. On `REVISION_CONFLICT`, read the current version before confirming a new write. A missing Session yields `NOT_FOUND`, and an archived Session yields `SESSION_ARCHIVED` on reads and writes.

HTTP clients can use `GET` or `POST` on `/v1/preferences/global` or `/v1/preferences/session/<session_ref>`. Send the management credential as a Bearer token. For `POST`, provide `Idempotency-Key`, `Content-Type: application/json`, and a body such as `{"action":"set","key":"language","value":"fr-FR","expected_version":0,"confirmed":true}`. For `clear`, omit `value`.

General uses global values. A TradingSession uses its override for each setting with global fallback. The agent reads language and timezone when it first persists a model request for an AgentRun. CLI and HTTP writes can take effect on that boundary without a process restart. Retries resend the saved request. Later model requests in the same Run use the same language and timezone choices, including after a restart or a change of Active Input. A Run with a saved request from before this feature continues with its original behavior.

`auto` follows the active user's language. An explicit language tag sets the language of model-generated replies. The built-in timezone has no effect on model requests until a timezone is explicitly set at global or Session scope. A configured timezone adds local display times alongside source timestamps in model-generated prose. Required UTC times, fixed notifications, sampling, candle close boundaries, trading semantics, and permissions retain their existing rules.

### Ordinary reminders

`ordinary_reminders` defaults to `true`. Set it globally or override it for an active TradingSession. A Session's explicit `false` mutes its ordinary reminders. `null` inherits the current global value. Read the target's `version` before each confirmed write. These commands assume both scopes start at version `0`.

```sh
mise exec -- pnpm --silent hrafn preferences global set ordinary_reminders true --expected-version 0 --request-id reminders-global --confirm
mise exec -- pnpm --silent hrafn preferences "session:$sid" set ordinary_reminders false --expected-version 0 --request-id reminders-mute --confirm
mise exec -- pnpm --silent hrafn preferences "session:$sid" clear ordinary_reminders --expected-version 1 --request-id reminders-inherit --confirm
```

The management API accepts the same key with a JSON boolean. For example, POST `{"action":"set","key":"ordinary_reminders","value":false,"expected_version":0,"confirmed":true}` to `/v1/preferences/session/<session_ref>`. The response to a read includes the explicit value and the effective value, source and source version.

The setting takes effect without a restart and applies to outbound market Watch and scheduled observation reminders. Watch processing and retained observations continue. Muted reminders are recorded as cancelled and stay cancelled after unmuting. The Outbox checks the current preference before dispatch. A request that has already started retains its actual delivery outcome. Interactive replies, approval cards, scheduled discussion timers, evidence corrections, account and safety alerts, fills, protection failures and manual review notices retain their existing delivery and authorization rules.

## Check preference status

Run `hrafn config status global` or `hrafn config status "session:$sid"`. The read-only management API returns the same JSON with `GET /v1/config/status/global` or `GET /v1/config/status/session/<session_ref>` and the same `CONFIG_AUTH_TOKEN` Bearer credential.

- `desired_version` reports the committed scope version and the global version read in the same SQLite snapshot. A Session can inherit a new global value without its own version changing.
- `resolution.state: ready_for_new_run` includes the resolved version, explicit values and per-field source and source version. The `agent` role takes this snapshot when it first persists an Anthropic request. `failure_reason` is `null` on success. `INVALID_STORED_PREFERENCES` reports a validation failure with a null effective version and omits those values.
- `active_run.state: adopted` identifies the version recorded by a queued or running AgentRun when it persisted its first model request. It can differ from the version ready for a new Run. The other states are `no_active_run`, `awaiting_model_request`, `unsupported_model`, and `version_unknown` for a saved request without version evidence. These states describe durable records. They do not report Agent liveness or model delivery.
- `latest_change` identifies the request that wrote the current version of the selected scope, when that write has a change record. The value is `null` for built-in version `0` and pre-existing versions without a change record. SQLite retains the full record of each new write, including the previous value of the changed field and the resulting explicit values.

## Manage business credentials

Give authorized clients the loopback API port and a separate `CONFIG_AUTH_TOKEN`. Core owns the [private JSON directory](../bootstrap/README.md#业务凭据与升级) on its host. Use a private terminal for human input. Enter one compact JSON object at the hidden prompt. Ctrl-C cancels. For automation, pass UTF-8 JSON from a protected pipe or file to `--stdin`. Never put credentials in arguments, shell history, debug traces, conversation messages or model prompts. Keep identifiers, model names and endpoint paths public. URLs cannot contain credentials, a query or a fragment.

```sh
hrafn provider add local
hrafn provider update local --stdin < "$private_patch"
hrafn provider rotate local --stdin < "$private_rotation"
hrafn credential provider get local
hrafn credential exchange add "$account_ref" --stdin < "$private_account"
hrafn credential telegram add
hrafn credential telegram list
hrafn credential telegram rotate "$ref"
hrafn credential exchange delete "$account_ref" --confirm
```

All three purposes accept `list`, `get ID`, `add ID`, `update ID`, `rotate ID` and `delete ID --confirm`. Telegram can generate a UUID on add. `provider` is shorthand for `credential provider`. Add supplies the complete private value. Update merges named fields and replaces whole arrays. Rotate accepts only the specified key fields. Deletion requires the flag and never prompts. Deleting a record stops future use of that record. It cannot cancel an in-flight request or an existing exchange order.

| Purpose and ID | Private JSON fields on add | Fields on rotate |
| --- | --- | --- |
| Provider, lowercase name | `protocol` set to `messages`, `base_url`, `timeout_ms`, `models`, `api_key`, optional `enabled` | `api_key` |
| Exchange, lowercase AccountRef UUID | `kind` set to `backpack_read`, `external_account_id`, `api_key` and `api_secret` (32 bytes each, base64) | `api_key` and `api_secret` |
| Exchange, lowercase [Mainnet signer address](../../docs/HL_MAINNET.md) | `kind` set to `hyperliquid_mainnet_signing`, `signing_key` for the authorized API Wallet | `signing_key` matching the same address |
| Exchange, lowercase Testnet signer address | `kind` set to `hyperliquid_testnet_signing`, `signing_key` for the authorized signer | `signing_key` matching the same address |
| Telegram, lowercase UUIDv4 | `token`, optional `api_base` for local replay, defaults to the Bot API | `token` for the same Bot |

A new signer requires a new record and grant. Changing a Backpack account or a Bot requires a separate identity. Adding credentials grants no account access, Session binding or execution permission. A Provider address change must include its key. Select the new destination explicitly. Rotation preserves the reference, so the next call uses the new key even on an existing Run.

The [shared management contract](../contracts/credentials.ts) accepts `POST /v1/config/credentials` with `purpose`, `action`, `id` (except list), `value` for writes or `confirmed: true` for delete. JSON results contain `schema_version`, `kind`, `purpose` and `records`. Records contain only ID, kind, configured/disabled/deleted status, Provider version or Bot ID. Status describes local configuration. The CLI writes success to stdout (0) and JSON errors to stderr (2 invalid input, 7 client configuration, 8 unauthorized, 9 missing, 10 conflict, 11 unavailable or unknown outcome, 12 oversized response). After a lost management reply, inspect status before deciding what to do next.

## Select a Messages model

A Provider input looks like this before the client supplies the key. Replace the placeholder only in the hidden prompt or private input stream.

```json
{"protocol":"messages","base_url":"http://127.0.0.1:3425","timeout_ms":30000,"models":[{"model":"remote/vendor/model-id","max_tokens":8192,"default_max_tokens":2048}],"api_key":"<private-input>"}
```

Use an HTTPS Messages base URL for direct access or the local Magpie base URL for forwarding. Core appends `/v1/messages`. Keep every prefix in the model ID. Each entry sets a token ceiling and can set `default_max_tokens` and `max_timeout_ms`. The default output limit is the lesser of 1024 and the ceiling. The maximum timeout is 300000 ms. Choose a Provider after adding it.

```sh
hrafn model list
hrafn model use local "$model" --dry-run
hrafn model use local "$model" --confirm --expected-version "$version" --preview-id "$preview_id" --request-id global-1
hrafn config status model
hrafn model use local "$other_model" --scope "session:$sid" --dry-run
hrafn config status "model:session:$sid"
hrafn model clear --scope "session:$sid" --dry-run
hrafn provider test local "$model" --dry-run
```

Review each preview. Repeat the same command, replacing `--dry-run` with the confirmation flags shown above. Use that preview's `expected_version` and `preview_id` and a fresh request ID per operation. Keep the same ID and payload when retrieving a lost receipt. `model use` accepts `--max-tokens` and `--timeout-ms`. Confirmation saves the selection synchronously in Core, even with Agent offline. Clearing a Session restores inheritance. Existing Runs keep the original destination, model and resolved parameters through recovery. Changing defaults in a Provider record affects future selections. Select again to change the saved defaults.

Only a confirmed `provider test` sends a synthetic Ping. It sends no conversation history. Check the receipt's `outcome`. A failed Model Call returns a safe failure to the user. Correct the credential, retry explicitly or choose another model. No background probe or automatic switch runs. `config disable model` is the existing one-way stop for all scopes, including bound Runs. For a reversible pause of one Provider, update its `enabled` field.

## Preview call parameters or a connection preselection

```sh
hrafn preferences "session:$sid" set max_tokens 800 --dry-run
hrafn preferences "session:$sid" set max_tokens 800 --confirm --expected-version "$version" --preview-id "$preview_id" --request-id tokens-1
hrafn preferences "session:$sid" clear max_tokens --dry-run
hrafn preferences global set default_connection example-connection --dry-run
```

For API previews, POST the `action`, `key` and, for `set`, the `value` to `/v1/preferences/global/preview` or `/v1/preferences/session/<session_ref>/preview`. Confirm against the original preferences route with the returned `expected_version` and `preview_id`, the same edit, `confirmed: true`, and `Idempotency-Key`. `default_connection`, `timeout_ms` and `max_tokens` require a preview. The original confirmation syntax for language, timezone and reminders remains supported.

`timeout_ms` and `max_tokens` resolve independently. A Session value overrides the global value for that field. A null effective preference uses the selected Messages model's configured default. A Run records the resolved parameters with its model selection at claim time. `default_connection` is the connection reference to preselect in a future connection picker. The existing AccountBinding and approval flow continues to authorize Account access independently.

## Manage exchange connections

Set `CONFIG_AUTH_TOKEN` for the management commands. Register a Hyperliquid main wallet by its public address and network, then sync the connection's sub-accounts.

```sh
hrafn exchange connect hyperliquid --network TESTNET --master "$master" --dry-run
hrafn exchange connect hyperliquid --network TESTNET --master "$master" --confirm --expected-version "$version" --preview-id "$preview_id" --request-id exchange-connect-1
hrafn exchange sync "$connection_ref" --dry-run
hrafn exchange sync "$connection_ref" --confirm --expected-version "$version" --preview-id "$preview_id" --request-id exchange-sync-1
hrafn exchange list
hrafn account list --scope "session:$sid"
hrafn config status exchange
```

Use each preview's `expected_version` and `preview_id` for its own confirmation. The account directory shows the account reference, alias, network, read authorization and current binding. Use the separate `account-read` and Session commands to grant reads and confirm a binding. The directory's preselection leaves the existing binding in effect.

Use `exchange disable "$connection_ref" --dry-run` and the same confirmation flags to stop current reads through a connection. `config status exchange` shows the desired version, effective version and the latest apply result. A failed sync keeps the previous effective directory available. Retry a disconnected confirmation with the same request ID and payload to retrieve its receipt.

Use `config import exchange --dry-run` to preview adoption of the startup Hyperliquid account. If that address is a sub-account, include `--master "$master"` in both preview and confirmation. A successful import preserves the account reference, read authorization and existing bindings, and Core switches to the managed source. Connect, sync and import use public Hyperliquid reads.

The management API exposes `GET /v1/config/exchanges`, `GET /v1/config/accounts`, and `GET /v1/config/status/exchange`. Preview with `POST /v1/config/exchanges/preview` or `POST /v1/config/import/exchange/preview`. Confirm at the corresponding path without `/preview` with the preview's `edit`, `expected_version`, `preview_id`, `confirmed: true` and the `Idempotency-Key` header. [Exchange connection contract](../contracts/exchange-connections.ts)

## Manage the Telegram channel

Use `CONFIG_AUTH_TOKEN` with `hrafn config status telegram` or `hrafn channel status` to read the desired and effective versions, poll status, and application failures. `hrafn channel import` adopts the startup settings. To configure a new Bot, use `hrafn credential telegram add` at the hidden prompt, then rotate to the returned reference, set the allowlists, and enable the channel.

```sh
hrafn channel rotate --credential-ref "$ref" --dry-run
hrafn channel allow --chats="$chat_id" --users "$user_id" --dry-run
```

General is global. Once the bot can receive ordinary messages from an allowed user in an allowed chat, the first standalone text in a new regular topic creates a Session and starts the conversation. Subsequent messages use that Session. Describe changes in plain language and tap the original card to confirm, reject or defer. [Conversation and recovery](../../docs/SESSION_CONVERSATION.md)

Use the optional route commands below only to assign an existing Session to a topic.

```sh
hrafn channel route --session "$sid" --chat-id="$chat_id" --topic-id "$topic_id" --dry-run
hrafn channel route --session "$sid" --chat-id="$chat_id" --topic-id "$topic_id" --confirm --expected-version "$version" --preview-id "$preview_id" --request-id telegram-route-1
```

Use each operation's own `expected_version` and `preview_id` for confirmation. `channel unroute --session "$sid"` removes the Topic route, `channel disable` stops Telegram, and `channel revoke` also removes access to the active credential. Removing a route does not revoke access. The next eligible text in an unmapped topic can create a new Session. Credential rotation verifies the same Bot identity before transferring polling. The Outbox retains each original destination and checks current permissions before sending.

## Read Session facts

Use `account-read <account_ref>` to see the current read authorization. To change it, supply `grant` or `revoke`, `--revision` with the reported revision, and `--confirm`. Use `facts <session_ref> --refresh` after confirming the separate account binding. [Account setup and replay commands](../../docs/READ_ONLY_FACTS.md)

With simulation enabled, confirm the demo account binding, then run `facts <session_ref> --refresh`. Copy `account.source` into the proportion order's `quantity.basis`. Read the current position and its available reduction quantity in `account.positions` and `account.reducible`. A legacy simulator response with no `open_orders` field appears as unknown in the CLI.

For public BTC price checks, the core can use `HRAFN_MARKET=hyperliquid` without an account binding. A Session can request closed 15m candles and register a close Watch. Public mainnet prices do not establish the price or available collateral for a Testnet order. See [Testnet execution and reconciliation](../../docs/HL_TESTNET.md).

## Follow a Session

Run `mise exec -- pnpm --silent hrafn session <session_ref>` to read Watch status, reminders, and discussion history. To submit a structured command, add `--request-id <id>` and pass its JSON on stdin. Use the same request ID and JSON after a disconnect. [Watch commands and examples](../../docs/SESSION_WATCH.md)

Read `episodes` to see each episode’s pinned version and closure reference. Match `orders` and `fills` by `episode_ref` and look for `kind=recap` in `context.records`. An empty position list alone cannot establish closure. Send `{"kind":"read_recap"}` on stdin to request the most recently closed episode. Specify `episode_ref` for a single episode or `episode_refs` for two to ten distinct episodes. See [episode history and recap requests](../../docs/TRADING_EPISODES.md).

For a long history, use `session <session_ref> --limit 50` and pass each `next_cursor` to `--cursor` until it is `null`. See the [pagination guide](../../docs/SESSION_WATCH.md#分页读取长会话) for response fields and recovery steps.

## Inspect a database

`inspect` reads an existing Hrafn SQLite database. It requires database `PRAGMA user_version` 1. `--scope` selects an exact ConversationScope ID. `--limit` selects 1 to 100 recent rows per table and defaults to 20. Counts cover all matching rows.

Success prints one JSON object to stdout. It includes status counts and recent diagnostics for Inbox, AgentRun, Job, and Outbox. The output uses allowlisted status, kind, and operation labels, plus counters and timestamps. It omits row IDs, scope IDs, message bodies, account and channel identifiers, and credentials.

Add `--execution` to include an `execution` object in the same snapshot. It contains only counts under fixed keys.

| Key | Counts |
| --- | --- |
| `jobs.submit_order`, `jobs.reconcile_order` | Total jobs and counts for `queued`, `running`, `succeeded`, `cancelled`, and `dead_letter` |
| `order_attempts` | Total attempts and counts for `prepared`, `running`, `succeeded`, `failed`, and `response_lost` |
| `order_attempts.unknown` | Attempts in `response_lost` or with a reconciliation outcome of `unknown`. Each matching attempt counts once. |
| `order_attempts.manual_review_requested` | Attempts with a recorded manual review request |
| `orders` | Total orders and counts for `unknown`, `open`, `partially_filled`, `filled`, `cancelled`, `rejected`, and `expired` |
| `fills.total` | Stored fill rows, counted independently of job, attempt, and order states |

With `--scope`, jobs match the exact ConversationScope ID. Attempts match the Session that owns the scope. Orders and fills each match their own stored origin Session. General has zero execution counts. Omit `--scope` to count across the whole database, including unattributed orders and fills. `--limit` applies to recent diagnostics only.

`--execution` reads aggregate counts from the private snapshot and reuses the same exit codes. It runs with the trading services offline. A Hyperliquid replay attempt can count toward both `succeeded` and `manual_review_requested` when its submission report conflicts with the independently verified order. The queued reconciliation job and the verified order and fills are counted separately.

Use the detailed views to trace one request from the Inbox to its Run and delivery. Supply the stored identifiers locally.

```sh
mise exec -- pnpm --silent hrafn inspect scope "$SCOPE_ID" --db "$DB" --request "$REQUEST_ID"
mise exec -- pnpm --silent hrafn inspect scope "$SCOPE_ID" --db "$DB" --event "$EVENT_ID"
mise exec -- pnpm --silent hrafn inspect run "$RUN_ID" --db "$DB"
mise exec -- pnpm --silent hrafn inspect watch "$WATCH_ID" --db "$DB"
```

For a scope timeline, `--since-ms` and `--until-ms` are inclusive UTC millisecond bounds. Choose either `--event` (Inbox or Run event ID) or `--request` (optionally qualified with `--source`). Check the input outcome and channel delivery separately. A missing Run alone cannot establish intentional silence. Keep detailed output private.

`inspect watch <watch_ref> --db <path> [--limit <n>]` reports Market Watch receipts, triggers, and deliveries. If the sampling clock moves back before the selected slot, a `missed_slot` receipt can appear as `recorded` when its query and skipped-slot count agree with the sampling interval and registration time. Its `input` is `null`, and the batch contributes no deliveries. A missing check in a regular batch with a trigger can share that batch’s input and delivery. Each output group has its own `--limit`.

`inspect` copies the main file and any WAL from read-only file descriptors. SQLite recovers the WAL and runs the read transaction in a private temporary directory. The command needs temporary disk space for the copy and SQLite's sidecars. It removes the directory on success and handled errors. Abrupt termination can leave a private `hrafn-inspect-*` directory in the system temporary directory.

A live WAL database must have both its WAL and shared-memory files. `inspect` reads the two 48-byte WAL-index headers in the shared-memory file before and after copying. The headers must agree, pass SQLite's header checksum, and use WAL-index format 3007000 in the host's byte order. SQLite rebuilds the WAL index from the copy. The recovered last committed frame must match the source, including the WAL salts and frame checksum when there is a committed frame. An empty WAL is valid when both indexes show zero committed frames. SQLite recovery excludes uncommitted and stale tail frames. [SQLite WAL-index format](https://sqlite.org/walformat.html#the_wal_index_header)

A missing or inconsistent WAL index, a file change during copying, a nonempty rollback journal, or multiple hard links to a database file causes exit `4`. If the source keeps changing, try again when the writer is idle or inspect a SQLite backup.

| Exit | Meaning |
| --- | --- |
| `0` | Success or help |
| `2` | `INVALID_ARGUMENTS` |
| `3` | `DATABASE_UNAVAILABLE` |
| `4` | `DATABASE_SNAPSHOT_UNAVAILABLE` |
| `5` | `SCOPE_NOT_FOUND` |
| `6` | `UNSUPPORTED_DATABASE_VERSION` |

Errors print one JSON object to stderr with `schema_version` and `error.code`. The JSON format has its own `schema_version`, separate from SQLite `user_version`.
