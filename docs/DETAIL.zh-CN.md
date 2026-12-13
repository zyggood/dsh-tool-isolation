# 工具隔离

## 它改了什么

DSH 解析一个会话的工具表时，是沿着 scope 链走的。注册在 Host/全局层的一切都会被
每个会话*继承*，压在会话所属预设自己声明的内容之上。所以内置工具，以及每一个把
工具注册到全局的第三方或 MCP 插件，都会到达一个从没要过它们的预设。

对于预设名列 `presets`（默认 `minimal`）的会话，这个插件在**该 agent 自己的
scope** 上挂一条限制：

```js
agent.ctx.tools.restrict({ allow: [/* 预设自己的工具名 */] })
```

因为限制写在 agent 这一层，它只会与 agent *继承*来的名字相交。两个结果：

- 预设自己注册的工具被列进白名单，因此保留。
- 所有从全局继承来的名字都从模型 schema 里消失，并在执行层被拒绝。包括会话开始
  之后才连上的 MCP 服务器：白名单会屏蔽它没听说过的名字。

## 为什么挂在 agent 而不是 preset 层

挂在 preset 层的限制会被 agent *继承*，于是 agent 的视图会把它同样套在预设自己的
工具上——在那里写 `allow: []` 会连预设的 shell 一起杀掉。而写
`allow: ['pwsh']` 在那里还必须把它当作*全局*名字来点名，在全局没有 `pwsh` 的部署
里会直接抛 `unknown global tool`。

放在 agent 这一层，两个问题都消失：`restrictableNames` 包含每一层继承来的名字，
而 agent 自己注册的那部分不受限制影响。

## 怎么区分预设自己的工具与继承来的工具

插件按对象引用比较定义：

```js
ctx.tools.registered(name, agent) !== ctx.tools.registered(name)
// （在 DSH 0.2.3-alpha.2 上自动回退到 ctx.tools.get(name, agent) !== ctx.tools.get(name)）
```

当 agent 只是继承了一个全局注册时，两次调用返回的是同一个定义对象。预设注册或
*覆盖*了同名工具，则会在 agent 的视图里放下另一个对象，于是 `true` 表示「这个
名字是预设自己的」。读取可限制集合时，在 DSH `0.2.3-alpha.4+` 上优先使用
`tools.names(agent).restrictable`，在 `0.2.3-alpha.2` 上自动回退到
`tools.view(agent).restrictableNames`；若遇到未知宿主 API，插件会记录告警并
跳过限制（fail-open），避免误清空预设自身工具。重新计算之前会先释放旧限制，因为
限制生效期间 agent 的视图会隐藏被屏蔽的名字，把它们误判成预设自己的。

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `presets` | `['minimal']` | 要隔离的预设 id。填 `[]` 是显式停用这一行。 |
| `extraAllow` | `[]` | 要保留的全局名字。尚未注册的名字会被忽略，行照常激活。 |
| `extraDeny` | `[]` | 从放行列表里剔除的名字，包括预设自己的。 |

`extraDeny: [read_image]` 会把 `minimal` 变成纯单 shell。

## 什么时候重算

| 时机 | 原因 |
|---|---|
| 插件启动 | 已经存在的 agent |
| `agent/created` | 新 agent，在它的预设挂载完成之后 |
| `agent-preset/selected`、`session/event` | 空白会话切换预设 |
| `tools/change` | 出现新的全局工具，或预设工具加载完成 |
| `agent/disposed` | 忘掉这个 agent 并解除它的限制 |
| 插件卸载 | 解除这一行挂上的所有限制 |

`restrict()` 自己也会发出 `tools/change`。监听器会忽略插件自己写入期间的事件；一次
计算中如果观察到并发注册，会有次数上限地重来一轮，因此真正的迟到注册仍会被正确
归类，而不会递归。

## 限制

- 预设在这一行挂载*之后*才注册的工具不会被过滤——那属于预设，会被保留。
- 同一个 scope 上的多条限制是相交的，所以两行相同配置只能让工具面更窄，不会更宽。
- `standard` 以及其他没被点名的预设完全不受影响。

跑起来的版本请以英文页为准：[DETAIL.md](DETAIL.md)。
