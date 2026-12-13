# SQLite 文件连接

调用 `open_database` 为当前角色建立文件连接。每个连接由一个专用 Worker 持有。`schema.sql` 保留独立执行方式。Worker 校验原脚本的 `BEGIN IMMEDIATE` 和 `COMMIT` 边界，在自己的写事务内识别文件并为版本为 0 的空库执行同一段 DDL。已有库须匹配当前版本和 schema。文件验证通过后启用并回读 WAL，避免修改未知库的日志模式。

```ts
import { open_database } from "./db.js";

const db = await open_database("./hrafn.sqlite", { busy_timeout_ms: 5000, max_attempts: 3 });
try {
	const { sqlite_version, journal_mode } = await db.execute("get_database_info", undefined);
	console.log(sqlite_version, journal_mode);
} finally {
	await db.close();
}
```

## 注册本地操作

在 `db-operations.ts` 的 `database_operations` 中增加固定名称和 `define_operation("write", input_schema, run)`。调用方使用 `db.execute(name, args, signal?)`。参数类型来自 Zod schema，返回类型来自同步函数。操作应在同一个函数内完成本地读取、检查和写入。第 03 项可用这个接口在一个写事务内对来源去重、分配 Inbox 序号并创建或合并唤醒 Job。仅查询的操作注册为 `read`。事务由 Worker 管理，网络和模型调用应在事务外运行。

## 等待与恢复

- `busy_timeout_ms` 默认 5000 毫秒，先传给 SQLite 构造函数，再显式设置并回读。`max_attempts` 默认 3，含首次尝试。遇到 `SQLITE_BUSY` 主码时，Worker 回滚仍开启的事务，并重新执行整个操作。最终的 `DatabaseError.failure` 保留 SQLite 主码和扩展码。
- `close()` 拒绝新请求，等待已接收请求完成和 Worker 退出。回滚失败会废弃连接。
- `AbortSignal` 可取消排队和未进入提交的请求。取消检查位于事务边界，SQLite 同步调用须先返回。一旦提交开始，调用仍可能收到成功结果。`cancelled` 表示未提交。
- Worker 退出、回执丢失或连接废弃时，在途请求可能收到 `outcome_unknown`。重新开库，按原业务身份查证，再决定是否重试。

`mise exec -- pnpm test:db` 运行独立执行 schema 的测试、文件连接竞争和恢复测试。五轮探针记录 Node 与 SQLite 版本、独立持锁进程造成的 BUSY 等待、该窗口内的主线程回调数，以及 100 笔短写的耗时和成功数。`node:sqlite` 仍是实验性 API。升级前后在同一主机运行同一命令，比较连接、竞争、取消、提交失败、进程强杀和文件重开结果。

### 同机版本对照

2026-12-13 在同一台 macOS arm64 主机上使用 `f6f99ad` 的文件树。依次把两套 Node.js 放在当前进程的 `PATH` 首位，运行同一份 `pnpm test:db`。按 Worker 报告核实实际版本。项目默认版本未变。

| Node.js | SQLite | 测试 | 五轮 BUSY 等待中位数 | 等待期间每轮主线程回调数 | 每轮 100 笔短写耗时中位数 | 短写成功 |
| --- | --- | --- | --- | --- | --- | --- |
| 24.13.1 | 3.51.2 | 55/55 | 241.63 ms | 20–21 | 26.41 ms | 500/500 |
| 24.24.0 | 3.54.1 | 55/55 | 244.87 ms | 19–22 | 26.97 ms | 500/500 |

两版并发打开均完成一次初始化。取消排队或未提交的操作后，已确认的数据仍在。延迟外键检查导致提交失败时，原连接回滚后仍可写。分别在提交前后强杀子进程，重新打开文件后只查到已提交的业务身份。上述耗时是单机实测，不能据此推断版本性能差异或断电耐久性。
