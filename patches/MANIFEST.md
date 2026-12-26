# 上游源码和补丁

| 组件 | 固定版本 | 功能 |
| --- | --- | --- |
| [Open WebUI](https://github.com/open-webui/open-webui) | [v0.13.5](https://github.com/open-webui/open-webui/tree/926f826eaef6179c092a936eede6c7363e425975) | 对话模式、推理档位、工具上下文控制、账号设置、跨端同步、用量显示 |
| [Sub2API](https://github.com/Wei-Shaw/sub2api) | [v0.2.29](https://github.com/Wei-Shaw/sub2api/tree/b0d97176144fddc6e860a011bb43e10397650165) | 模型目录、用量核算、用户权限、兼容接口、管理界面 |

每个目录里的 `UPSTREAM` 固定标签及其实际提交。`01-synthos-integration.patch` 是对应基线与修改后源码之间的完整差异，包含测试。两个补丁分别应用于各自上游。网页保留上游名称、图标和关于页面。

可从仓库根目录执行 `bash scripts/check-source.sh` 验证两个补丁。脚本会额外检查入口补丁能否应用。入口补丁由入口镜像的 Dockerfile 应用，源码目录中无需重复应用。

修改时间为 2026-12-26。上游许可和归属见 [第三方说明](../THIRD_PARTY.md)。
