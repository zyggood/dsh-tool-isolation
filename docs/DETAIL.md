# Tool isolation

## What it changes

A DSH session's tool list is resolved by walking its scope chain. Everything
registered at the Host/global layer is *inherited* by every session, above
whatever the session's agent preset declares for itself. The built-in tools and
every third-party or MCP plugin that registered globally therefore reach a
preset that never asked for them.

For a session whose preset is listed in `presets` (default `minimal`), this
plugin installs one restriction on the **agent's own scope**:

```js
agent.ctx.tools.restrict({ allow: [/* the preset's own tool names */] })
```

Because the restriction is written at the agent's scope, it intersects only the
names the agent *inherits*. Two consequences follow:

- The preset's own registrations are named in the allow list, so they survive.
- Every globally inherited name is hidden from the model schema and refused at
  execution. That includes an MCP server that connects after the session
  started: a whitelist masks names it has never heard of.

## Why the agent's scope and not the preset layer

A restriction written on the preset layer is *inherited* by the agent, so the
agent's view applies it to the preset's own tools as well — an `allow: []` there
would kill the preset's shell too. An `allow: ['pwsh']` there would additionally
have to name the tool as a *global* name, which fails with `unknown global tool`
in a deployment that does not register `pwsh` globally.

At the agent's scope both problems disappear: `restrictableNames` contains every
inherited name from every layer, and the agent's own registrations are exempt.

## How a preset tool is told apart from an inherited one

The plugin compares definitions by object identity:

```js
ctx.tools.registered(name, agent) !== ctx.tools.registered(name)
// (falls back to ctx.tools.get(name, agent) !== ctx.tools.get(name) on DSH 0.2.3-alpha.2)
```

The two calls return the very same definition object when the agent merely
inherits a global registration. A preset that registers or *overrides* the name
puts a different object in the agent's view, so `true` means "the preset owns
this name". Reading the restrictable set uses `tools.names(agent).restrictable`
on DSH `0.2.3-alpha.4+` and `tools.view(agent).restrictableNames` on
`0.2.3-alpha.2`; if an unknown host exposes neither introspection API, the
plugin logs a warning and skips restricting rather than wiping preset tools.
The previous restriction is released first, because while it is in force the
agent's view hides masked names and would mislabel them.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `presets` | `['minimal']` | Preset ids to isolate. `[]` disables the row explicitly. |
| `extraAllow` | `[]` | Global names to keep. A name not yet registered is ignored, so the row still activates. |
| `extraDeny` | `[]` | Names removed from the allow list, including the preset's own. |

`extraDeny: [read_image]` makes `minimal` a pure single shell.

## When it recomputes

| Moment | Why |
|---|---|
| Plugin start | Agents that already exist |
| `agent/created` | A new agent, after its preset finished mounting |
| `agent-preset/selected`, `session/event` | A blank session switching preset |
| `tools/change` | A global tool appeared, or a preset tool finished loading |
| `agent/disposed` | Forget the agent and lift its restriction |
| Plugin unload | Lift every restriction this row installed |

`restrict()` itself emits `tools/change`. The listener ignores writes made while
the plugin is applying, and a pass that observed a concurrent registration
repeats a bounded number of times, so a genuine late registration is still
classified without recursing.

## Limitations

- It does not filter a tool the preset registers *after* the row mounts — that
  tool belongs to the preset and is kept.
- Restrictions on one scope intersect, so two coincident rows for the same
  config can only narrow the surface, never widen it.
- `standard` and every other unnamed preset are untouched.

English detail for the running build. The Chinese page is
[DETAIL.zh-CN.md](DETAIL.zh-CN.md).
