# Hrafn debug CLI

Run these commands from the repository root.

```sh
mise exec -- pnpm --silent hrafn --help
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite --scope general-scope --limit 5
```

`inspect` opens an existing Hrafn SQLite database read-only. It requires database `PRAGMA user_version` 1. `--scope` selects an exact ConversationScope ID. `--limit` selects 1 to 100 recent rows per table and defaults to 20. Counts cover all matching rows.

Success prints one JSON object to stdout. It includes status counts and recent diagnostics for Inbox, AgentRun, Job, and Outbox. The output uses allowlisted status, kind, and operation labels, plus counters and timestamps. It omits row IDs, scope IDs, message bodies, account and channel identifiers, and credentials.

An active WAL database uses its WAL and shared-memory files to include committed records in one read transaction. If SQLite cannot acquire a safe snapshot, close the writer cleanly or use a SQLite backup.

| Exit | Meaning |
| --- | --- |
| `0` | Success or help |
| `2` | `INVALID_ARGUMENTS` |
| `3` | `DATABASE_UNAVAILABLE` |
| `4` | `DATABASE_SNAPSHOT_UNAVAILABLE` |
| `5` | `SCOPE_NOT_FOUND` |
| `6` | `UNSUPPORTED_DATABASE_VERSION` |

Errors print one JSON object to stderr with `schema_version` and `error.code`. The JSON format has its own `schema_version`, separate from SQLite `user_version`.
