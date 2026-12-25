# LinFun QQ Agent 记忆插件 0.36.0

将本目录放入兼容宿主的 `plugins/memory-vec/`，在宿主中启用插件。先启动记忆服务并创建项目和空间。在插件设置中启用 `protocolV1`，填写 `serviceBaseURL`（例如 http://127.0.0.1:8091）、`spaceId` 和项目凭据 `serviceToken`。端口以服务启动输出为准。

此插件支持上下文召回、人物状态修订、经验和采用回执。仅查看记忆不会自动将其计为已采用。包内不含记忆服务。通用 QQ-Agent 的插件在服务源码的 adapters/qq-agent 目录，两者按宿主选用其一。
