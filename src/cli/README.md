# Hrafn debug CLI

Run these commands from the repository root.

```sh
mise exec -- pnpm --silent hrafn --help
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite
mise exec -- pnpm --silent hrafn inspect --db ./fixture.sqlite --scope general-scope --limit 5
```

`inspect` reads an existing Hrafn SQLite database. It requires database `PRAGMA user_version` 1. `--scope` selects an exact ConversationScope ID. `--limit` selects 1 to 100 recent rows per table and defaults to 20. Counts cover all matching rows.

Success prints one JSON object to stdout. It includes status counts and recent diagnostics for Inbox, AgentRun, Job, and Outbox. The output uses allowlisted status, kind, and operation labels, plus counters and timestamps. It omits row IDs, scope IDs, message bodies, account and channel identifiers, and credentials.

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
