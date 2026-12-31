# 工具隔离

把一个预设的工具面收窄到它自己声明的那几个。

在 DSH 里，每个会话都会继承注册在 Host/全局层的工具——内置工具，以及所有把
工具注册到全局的第三方与 MCP 插件。像 `minimal` 这样只想保留一个 shell 和一个
读图工具的预设，实际交给模型的仍然是整个全局工具表。

这个插件只收紧这一点。对于它指定的预设（默认 `minimal`）的会话，它在**该会话
自己的 scope** 上挂一条白名单：`agent.ctx.tools.restrict({ allow })`，`allow`
里是该预设自己注册的工具。所有从全局继承来的工具都会从模型 schema 里消失，并且
在执行层被拒绝——包括会话开始之后才连上的 MCP 服务器，因为白名单会屏蔽它从没听说
过的名字。

除此之外什么都不做：不注册工具、不新建预设、不修改预设、不改 system prompt 或
persona、不改写上下文；没被点名的预设的会话完全不受影响。

## 安装

```sh
dsh plugin --profile web add dsh-tool-isolation
# GitHub 源：
dsh plugin --profile web add github:zyggood/dsh-tool-isolation
```

## 配置

```yaml
- insert:
    - id: tool-isolation
      name: dsh-tool-isolation
      config:
        presets: [minimal] # 对哪些预设生效
        extraAllow: []     # 额外放行的全局工具
        extraDeny: []      # 额外剔除的工具（含预设自己的）
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `presets` | `['minimal']` | 要隔离的预设 id；填 `[]` 等于停用这一行。 |
| `extraAllow` | `[]` | 要保留的全局工具。尚未注册的名字会被忽略，行照常激活，工具出现后才生效。 |
| `extraDeny` | `[]` | 从放行列表里剔除的名字，包括预设自己的工具。 |

想让 `minimal` 变成纯单 shell，把 `extraDeny` 设成 `[read_image]`。

改完 profile patch 里的 `config` 后让这一行重新组合；之后新建的对应预设会话就会用新
配置。已经在跑的会话会在下一次 `tools/change` 或切换预设时重算。

## 它不做什么

- 不碰 `standard` 或其他任何预设——除非你点名。
- 不新增、不删除、不修改预设。被隔离的预设必须本来就在。
- 不过滤预设或会话**直接注册在 agent 自身作用域**上的工具（例如由 `dsh-acp-idea` 为当前会话挂载的 `jetbrains_air_ide` MCP）——只有从全局层继承来的工具会被屏蔽。

## 推荐搭配 `dsh-step-meter`

收窄工具面可以大幅降低每步的 Schema 固定开销；搭配 [`dsh-step-meter`](https://github.com/zyggood/dsh-step-meter) 提供每步上下文占用与耗时反馈，有助于隔离后的会话在更少步数内收敛，避免小步细碎发散。

## 停用与卸载

在 **插件** 页停用这一行，或从 profile patch 里删掉那段 `- insert:`，然后重启。
要彻底移除，从 **插件** 页卸载这个 bundle。

## 验证

`npm test` 覆盖白名单算术和每一个生命周期时机，跑在一个模拟 `ToolsService.view` /
`restrict` 语义的假注册表上。`npm run test:integration` 拉起本机 Desktop 的真实服务
栈——真实 `Loader`、`ToolsService`、挂载真实预设行的 `AgentPresetRegistry`、真实
`AgentLoop` 会话与 `Session` 日志——断言可见性、可执行性、迟到 MCP、预设切换与卸载。

---

English: [README.md](README.md)。

## DSH Plugin 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
