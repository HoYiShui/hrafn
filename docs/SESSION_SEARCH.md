# Session 历史检索

Session 模型可用 `search_context` 找回近期上下文窗口之外的观点、证据和原讨论。`list_episodes`、`get_episode` 和 `list_watches` 分别读取轮次索引、单个轮次和观察安排。

| 工具 | 输入与结果 |
| --- | --- |
| `search_context` | `query` 是 1 到 160 个字符的字面片段。搜索过去的用户讨论、讨论记录、证据、更正、Memory 和可读 Recap。每条命中包含围绕关键词的摘录，以及原输入引用或 ContextRecord 引用和修订号。可见的记录来源还带原讨论引用。 |
| `list_episodes` | 可选 `status`、`limit` 和 `offset`。按开始时间从新到旧列出轮次、状态、时间和固定的 SystemVersion 引用及修订号。 |
| `get_episode` | 用 `episode_ref` 读取同一 Session 的轮次。结果含其固定 SystemVersion 和当前可引用的参与及结束来源版本。未知或不可读的轮次返回 `episode: null`。 |
| `list_watches` | 可选 `kind`、`status`、`limit` 和 `offset`。按创建时间从新到旧列出观察和讨论定时器的状态、修订、到期时间及固定的 SystemVersion。 |

搜索按时间从新到旧返回结果。ASCII 字母忽略大小写，`%`、`_`、引号和其他标点按字面匹配。`limit` 默认为 6，最大为 12。两个列表接受 0 到 10000 的 `offset`。`truncated: true` 表示当前结果还有省略项。搜索可缩小关键词范围，列表可增加偏移量。摘录最多 360 个 UTF-16 码元，`partial: true` 表示该段文字还有省略。空数组表示当前范围内没有可读匹配。

宿主确定 Session、输入及读取范围。原始讨论限于同一来源、发送者和路由。搜索结果使用白名单字段，账户凭据、原始账户快照、Watch 意图和投递数据均不进入结果。用 `build_session_context` 的 `source` 参数按引用和修订读取仍可访问的 ContextRecord。历史文字、提案结果和 Watch 状态只供引用。任何新决定依照当前用户输入和确认流程处理。

宿主在恢复已保存的工具结果、组装后续模型请求和返回回复时重新验证来源与权限。绑定、读授权或结果来源发生变化时，失效的快照不再复用。模型可重新查询当前可读结果。
