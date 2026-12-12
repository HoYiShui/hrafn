# src/store

`schema.sql` 是唯一 SQLite DDL，仍是未部署的空库定义。`db.ts` 明确抛出未实现错误；生产驱动、连接初始化、事务、重试和迁移均未实现。未来为各业务模块提供持久化实现，不解释用户批准。`tests/db` 的 node:sqlite 仅用于 SQL 验证，不代表生产驱动选型。
