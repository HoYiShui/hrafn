# 协议边界解析

从 `parsers.ts` 导入运行时 parser，从 `protocols.ts` 导入协议类型。`parse_timestamp_ms`、`parse_claim_generation`、`parse_revision` 和 `parse_decimal_string` 接受 `unknown`，返回协议定义的 `Result`。其余业务消息 parser 的声明供后续接入使用。

时间为非负安全整数，代次和 revision 为正安全整数。`parse_decimal_string` 接受带可选负号和小数部分的十进制字符串，保留原值及精度。具体字段的取值范围由相应业务边界校验。解析错误仅包含字段路径和固定原因。
