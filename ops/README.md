# ops

未来承载运行配置与部署说明，依赖真实角色生命周期及存储实现。当前未实现部署、systemd unit 或备份恢复脚本；根目录 [.env.example](../.env.example) 保留为配置示例，本次 bootstrap 不加载它。后续按角色提供最小配置：agent 可有 LLM 配置但无交易所凭据；reconciler 取得独立读取授权并可写核对事实。
