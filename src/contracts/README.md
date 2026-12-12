# src/contracts

纯协议唯一事实源为 `protocols.ts`，仅有 type/interface/declare；`parse_timestamp` 等声明尚无运行时实现。不得混入 Zod 或 SDK 类型。当前唯一运行时边界 parser 在 `../bootstrap/options.ts`，只解析启动参数；未来业务 parser 应独立文件，依赖纯协议与 Zod。
