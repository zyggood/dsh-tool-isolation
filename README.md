# Tool isolation

Keeps one agent preset's tool surface to what that preset declares.

In DSH every session inherits the tools registered at the Host/global layer —
the built-in tools, and every third-party or MCP plugin that registered a tool
globally. A preset like `minimal`, which wants one shell and an image reader,
still ends up offering the model the whole global catalogue.

This plugin narrows that. For sessions of the presets it names (default
`minimal`) it installs one whitelist on the **agent's own scope**:
`agent.ctx.tools.restrict({ allow })`, where `allow` lists the tools the preset
registers for itself. Everything globally inherited is hidden from the model
schema and refused at execution — including an MCP server that connects after
the session already started, because a whitelist masks names it has never heard
of.

Nothing else changes. It registers no tool, adds no preset, edits no preset,
changes no prompt or persona, rewrites no context, and does nothing at all to a
session of a preset it was not asked to isolate.

## Install

```sh
dsh plugin --profile web add dsh-tool-isolation
# GitHub fallback:
dsh plugin --profile web add github:zyggood/dsh-tool-isolation
```

## Configuration

```yaml
- insert:
    - id: tool-isolation
      name: dsh-tool-isolation
      config:
        presets: [minimal] # which presets to isolate
        extraAllow: []     # global tool names to keep anyway
        extraDeny: []      # preset tool names to drop anyway
```

| Field | Default | Meaning |
|---|---|---|
| `presets` | `['minimal']` | Preset ids whose sessions get the whitelist. `[]` disables the row. |
| `extraAllow` | `[]` | Global tools to keep. A name that is not registered yet is ignored, so the row still activates; it takes effect when the tool appears. |
| `extraDeny` | `[]` | Names removed from the allow list, including the preset's own. |

To make `minimal` a pure single shell, set `extraDeny: [read_image]`.

Change the row's `config` in the profile patch and recompose the row; a new
session of the affected preset picks the config up. Sessions already running
recompute on the next `tools/change` or preset selection.

## What it does not do

- It does not touch `standard` or any other preset unless you name it.
- It does not add, remove, or modify a preset. The presets it isolates must
  already exist.
- It does not filter tools a preset or session registers *directly on the
  agent's own scope* (for example, an IDE-injected session MCP server such as
  `dsh-acp-idea`'s `jetbrains_air_ide`) — only globally inherited tools are
  masked.

## Pairing with `dsh-step-meter`

Narrowing the tool surface significantly cuts per-step schema overhead, while
pairing with [`dsh-step-meter`](https://github.com/zyggood/dsh-step-meter) gives
the model per-step context and elapsed-time feedback so isolated sessions
converge in fewer steps without drifting into long fine-grained loops.

## Turning it off

Disable the row in **Plugins**, or delete the `- insert:` block from the profile
patch, then restart. To remove the package entirely, uninstall the bundle from
**Plugins**.

## Verification

`npm test` covers the allow-list arithmetic and every lifecycle moment against
a fake registry that reproduces `ToolsService.view`/`restrict` semantics.
`npm run test:integration` boots the real Desktop service stack — the real
`Loader`, `ToolsService`, `AgentPresetRegistry` mounting real preset rows, real
`AgentLoop` agents and `Session` logs — and asserts visibility, executability,
late MCP arrival, preset switching, and unload.

---

中文说明见 [README.zh-CN.md](README.zh-CN.md)。

## DSH Plugin Listing Authorization

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
