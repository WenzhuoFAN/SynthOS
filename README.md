# SynthOS

将网页对话、桌面工作区和模型网关连接起来的源码快照。网页基于 Open WebUI，网关接入 Sub2API，桌面客户端使用 Electron，支持 macOS 与 Windows。

## 对话方式

| 模式 | 适用任务 | 随请求发送的内容 |
| --- | --- | --- |
| 普通对话 | 网页搜索、附件、工具、桌面工作区 | 启用的工具说明、上下文和任务所需的数据 |
| 纯对话 | 文字问答、翻译、改写 | 已完成的问答与当前输入。关闭工具和标题、推荐问题等后台生成 |

网页在输入框旁的加号菜单中切换。桌面在侧栏新建「纯对话」。普通模式保留默认能力。已中止、失败或截断的回答不进入下一轮纯对话。纯对话仍通过网关发送文字，登录后可参与历史同步。

输入 token 已含缓存命中，输出 token 已含推理部分。两项明细分别列出，不重复计入合计。模型、上下文、缓存行为和工具调用都会影响实际用量。

## 查看和验证源码

| 目录 | 内容 |
| --- | --- |
| [patches](patches/MANIFEST.md) | 两个固定的上游基线和相应的完整差异 |
| [key-router](key-router) | 请求鉴权、路由、计量和订阅状态 |
| [open-webui](open-webui) 与 [sub2api](sub2api) | 服务配置样例和入口组件 |
| [tools/synthos-desktop](tools/synthos-desktop) | 桌面主进程、界面、跨端同步和测试 |
| [tools/synthos-agent-setup](tools/synthos-agent-setup) | 开发工具配置助手 |

需要 Bash、Git、tar 和 patch。下列命令会核对上游标签指向的提交，并将补丁应用到新建的临时目录。检查结束时自动清理该目录。

```sh
bash scripts/check-source.sh
```

需要保留生成的源码时，指定一个尚不存在的目录。若已有上游 Git 仓库，可设置 `OPENWEBUI_LOCAL_REPO` 和 `SUB2API_LOCAL_REPO` 进行离线验证。

```sh
bash scripts/check-source.sh local-build
```

桌面测试使用 Node.js 22 或兼容版本。图形界面测试需要本地桌面会话。没有对应平台的 Codex 可执行文件时，相关集成测试会跳过。

```sh
cd tools/synthos-desktop
npm ci
npm test
npm run test:ui
```

## 自行配置

这是供阅读、验证和自行集成的源码。服务地址使用保留的 `synthos.example.invalid` 占位域名。应用配置、服务密钥、数据库、账户、付款资料和安装包均需自行提供或构建。配置自己控制的 HTTPS 域名时，请同时检查桌面登录回调、更新来源和域名校验规则。不得将生产凭据写进源码或测试文件。

使用上面的 `local-build` 目录时，下列命令在仓库根目录构建镜像。需要启用 BuildKit 的 Docker 和访问上游依赖的网络。构建本身不会启动任何服务。

```sh
docker build -t synthos-source-web:base -f local-build/open-webui/Dockerfile.local local-build/open-webui
docker build -t synthos-source-web:ingress open-webui/ingress
docker build -t synthos-source-router:local key-router
docker build -t synthos-source-gateway:local local-build/sub2api
```

Compose 文件展示各服务之间的依赖关系。网页项目依赖网关项目提供的独立网络。运行前需要准备自有凭据文件、管理员配置、数据库角色和服务间授权。示例没有预置可用的账户、支付设置或更新源。请在独立环境验证，避免与已有实例共用数据目录。本仓库不包含自动发布流程。

第三方组件的来源和使用条件见 [第三方说明](THIRD_PARTY.md)。
