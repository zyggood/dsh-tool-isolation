/**
 * Real integration test for `dsh-tool-isolation`.
 *
 * This is not a mock simulation. It boots the actual Desktop Host service
 * stack through the real Cordis `Loader` — the real `ToolsService`, the real
 * `AgentPresetRegistry` mounting real preset rows from YAML, the real
 * `AgentRegistry`/`AgentLoop` creating real scoped agents and real `Session`
 * logs — and installs the plugin exactly as its profile row would: as an
 * ordinary Host-plane bundle row.
 *
 * The tool registrations are deliberate fixtures:
 *
 *   global layer    pwsh, fake_mcp_tool, set_working_directory
 *   minimal preset  pwsh (overriding the global one), read_image
 *   standard preset pwsh (overriding the global one), read
 *
 * so the test can tell a preset's *own* `pwsh` from the inherited global one
 * by object identity, which is the whole basis of the plugin's allow list.
 *
 * Run it through the Desktop runtime so ASAR-hosted packages resolve:
 *
 *   $env:DSH_NODE_EXECUTABLE = '...\DeepSeek Harness.exe'
 *   node scripts/run-in-dsh.mjs test/session.integration.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(
  'C:/Users/zyggo/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json',
)

const { Context } = require('@deepseek-ai/cordis')
const { Loader } = require('@deepseek-ai/cordis-plugin-loader')
const { SessionProjectionRegistry } = require('@deepseek-ai/dsh-session-projection')
const { SessionStore, SessionId } = require('@deepseek-ai/dsh-session')
const { TokenMeter } = require('@deepseek-ai/dsh-token-meter')
const { SystemPrompt } = require('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = require('@deepseek-ai/dsh-tools')
let toolRegistryNative
try {
  toolRegistryNative = require('@deepseek-ai/dsh-tool-registry-native')
} catch {
  // Older DSH releases bundle the native tool registry inside ToolsService.
}
const { AgentRegistry } = require('@deepseek-ai/dsh-agent')
const { AgentPresetRegistry } = require('@deepseek-ai/dsh-agent-preset-registry')
const { AgentLoop } = require('@deepseek-ai/dsh-agent-loop')
const { LlmRuntime } = require('@deepseek-ai/dsh-llm')
const Group = require('@deepseek-ai/cordis-plugin-group').default
const nativeExecutor = require('@deepseek-ai/dsh-tool-executor-native')

const plugin = await import('../index.js')

/** This test file's directory, used as the resolution base for preset rows. */
const here = import.meta.dirname

/**
 * A tool name list, sorted, as the model would see it.
 * @param {object} tools - the live registry.
 * @param {object} scope - an agent or preset scope.
 * @returns {string[]} the visible names.
 */
function schemaNames(tools, scope) {
  const list = typeof tools.schemas === 'function' ? tools.schemas(scope) : tools.getAll(scope)
  return list.map(schema => schema.name).sort()
}

/**
 * The names a scope can actually execute.
 * @param {object} tools - the live registry.
 * @param {object} scope - an agent or preset scope.
 * @param {string[]} candidates - the names to probe.
 * @returns {string[]} the executable subset, sorted.
 */
function executableNames(tools, scope, candidates) {
  const lookup = typeof tools.executable === 'function'
    ? (name) => tools.executable(name, scope)
    : (name) => tools.get(name, scope)
  return candidates.filter(name => lookup(name) !== undefined).sort()
}

/**
 * Boot the real service stack the plugin, the presets, and the agents need.
 *
 * Order matters: `ToolsService` needs `systemPrompt`, the preset registry needs
 * `loader`, `sessionProjections`, and `agents`, and the agent loop needs
 * `agents`, `sessions`, `llm`, `tools`, `systemPrompt`, and
 * `sessionProjections`. `ctx.plugin()` returns a fiber that is also awaitable
 * and settles only after the plugin's `[Service.init]` finished, so each row is
 * awaited: the agent loop publishes its factory from init, and creating an
 * agent before that settles fails with "no agent factory registered".
 * @param {object} [pluginConfig] - the row config to mount the plugin with.
 * @returns {Promise<object>} the live context and the plugin's own fiber.
 */
async function boot(pluginConfig = {}) {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(join(here, 'fixtures') + '/').href

  await ctx.plugin(Loader)
  // `cordis:group` is a Loader builtin, installed by `mountRootInclude` in a
  // real boot rather than by the Loader itself. A preset row that carries an
  // `isolate` realm — the shipped `minimal` shell row does — needs it.
  ctx.get('loader').builtins.group = Group
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolsService)
  if (toolRegistryNative) await ctx.plugin(toolRegistryNative)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(AgentPresetRegistry, { default: 'minimal' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(nativeExecutor)

  assert.ok(ctx.get('tools') !== undefined, 'ToolsService is up')
  assert.ok(ctx.get('agents') !== undefined, 'AgentRegistry is up')
  assert.ok(ctx.get('agentPresets') !== undefined, 'AgentPresetRegistry is up')

  // The simulated third-party / MCP layer: plain global registrations.
  for (const name of ['fake_mcp_tool', 'set_working_directory']) {
    ctx.tools.register({
      name,
      description: `A simulated global tool named ${name}.`,
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() {
        return `${name} ok`
      },
    })
  }

  // Two real preset revisions, mounted from real rows.
  await ctx.agentPresets.register({
    id: 'minimal',
    name: 'Minimal',
    plugins: [
      { id: 'tool-pwsh', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'pwsh' } },
      { id: 'tool-read-image', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'read_image' } },
    ],
  })
  await ctx.agentPresets.register({
    id: 'standard',
    name: 'Standard',
    plugins: [
      { id: 'tool-pwsh', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'pwsh' } },
      { id: 'tool-read', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'read' } },
    ],
  })

  for (const preset of await ctx.agentPresets.list()) {
    assert.equal(preset.broken, undefined, `preset ${preset.id} mounted cleanly`)
  }

  const pluginFiber = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply }, pluginConfig)
  await pluginFiber

  return { ctx, pluginFiber }
}

/**
 * Create one real agent bound to a preset, as the Desktop session controller
 * does: mount the preset into the unpublished agent scope during setup, then
 * publish.
 * @param {object} ctx - the live context.
 * @param {string} id - the session id.
 * @param {string} presetId - the preset to mount.
 * @returns {Promise<object>} the live agent.
 */
async function createAgent(ctx, id, presetId) {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    meta: { agentPreset: presetId },
    setup: async agentCtx => {
      await ctx.agentPresets.mount(agentCtx, presetId)
    },
  })
  return handle.agent
}

/** Every name the global layer knows, for executable probes. */
const GLOBAL_NAMES = ['fake_mcp_tool', 'set_working_directory']

// ---- 1. the preset's own tools versus the inherited global ones ---------

{
  const { ctx, pluginFiber } = await boot()

  const minimal = await createAgent(ctx, 'iso-minimal', 'minimal')
  const standard = await createAgent(ctx, 'iso-standard', 'standard')

  console.log('\n--- minimal session ---')
  console.log('schemas: ', schemaNames(ctx.tools, minimal).join(', '))
  console.log('--- standard session ---')
  console.log('schemas: ', schemaNames(ctx.tools, standard).join(', '))

  assert.deepEqual(
    schemaNames(ctx.tools, minimal),
    ['pwsh', 'read_image'],
    'a minimal session sees only the tools its preset declares',
  )
  assert.deepEqual(
    executableNames(ctx.tools, minimal, [...GLOBAL_NAMES, 'pwsh', 'read_image', 'read']),
    ['pwsh', 'read_image'],
    'and the global tools are refused at execution, not merely hidden',
  )
  const lookupExec = (name, scope) => typeof ctx.tools.executable === 'function'
    ? ctx.tools.executable(name, scope)
    : ctx.tools.get(name, scope)
  for (const name of GLOBAL_NAMES) {
    assert.equal(ctx.tools.get(name, minimal), undefined, `${name} is invisible to minimal`)
    assert.equal(lookupExec(name, minimal), undefined, `${name} is not executable by minimal`)
  }

  // The preset's own registration overrides the global one, and identity is
  // what proves the plugin kept the right object.
  const scopedPwsh = ctx.tools.get('pwsh', minimal)
  const globalPwsh = ctx.tools.get('pwsh')
  assert.notEqual(scopedPwsh, globalPwsh, 'minimal owns its own pwsh')
  assert.ok(scopedPwsh !== undefined, 'and that is the one it keeps')
  assert.notEqual(ctx.tools.get('read_image', minimal), undefined, 'the preset-only tool survives')

  // ---- 2. standard is untouched ----
  assert.deepEqual(
    schemaNames(ctx.tools, standard),
    ['fake_mcp_tool', 'pwsh', 'read', 'set_working_directory'],
    'a non-isolated preset keeps the global tools',
  )
  for (const name of GLOBAL_NAMES) {
    assert.notEqual(ctx.tools.get(name, standard), undefined, `${name} is still visible to standard`)
    assert.notEqual(lookupExec(name, standard), undefined, `${name} is executable by standard`)
  }
  assert.equal(ctx.tools.get('read_image', standard), undefined, 'and read_image is not minimal\'s for it')

  // ---- 3. a late MCP tool is masked before it is ever classified ----
  ctx.tools.register({
    name: 'late_mcp_tool',
    description: 'A tool that connects after the session started.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      return 'late ok'
    },
  })
  // The registry emits `tools/change` on its own; the plugin must have reacted
  // by the time this returns, because the mutation is synchronous.
  assert.equal(ctx.tools.get('late_mcp_tool', minimal), undefined, 'a late global tool is invisible to minimal')
  assert.equal(lookupExec('late_mcp_tool', minimal), undefined, 'and not executable by minimal')
  assert.notEqual(ctx.tools.get('late_mcp_tool', standard), undefined, 'but standard still sees it')
  assert.deepEqual(schemaNames(ctx.tools, minimal), ['pwsh', 'read_image'], 'the allow list did not need to grow')

  console.log('ok - a late global MCP tool is masked without naming it')

  // ---- 4. blank-session preset switching ----
  // `late_mcp_tool` is global by now, so a standard session sees it too.
  const blank = await createAgent(ctx, 'iso-blank', 'standard')
  assert.deepEqual(
    schemaNames(ctx.tools, blank),
    ['fake_mcp_tool', 'late_mcp_tool', 'pwsh', 'read', 'set_working_directory'],
    'the blank session starts on standard',
  )

  const switched = await ctx.agentPresets.select(blank, 'minimal')
  assert.equal(switched, 'minimal')
  assert.deepEqual(schemaNames(ctx.tools, blank), ['pwsh', 'read_image'], 'standard -> minimal isolates immediately')
  assert.equal(lookupExec('fake_mcp_tool', blank), undefined, 'and the global tools stop executing')
  assert.equal(lookupExec('late_mcp_tool', blank), undefined, 'including the one that arrived late')

  // And back: isolation must lift, not linger.
  const reverted = await ctx.agentPresets.select(blank, 'standard')
  assert.equal(reverted, 'standard')
  assert.deepEqual(
    schemaNames(ctx.tools, blank),
    ['fake_mcp_tool', 'late_mcp_tool', 'pwsh', 'read', 'set_working_directory'],
    'minimal -> standard lifts the restriction',
  )
  assert.notEqual(lookupExec('fake_mcp_tool', blank), undefined)

  console.log('ok - a blank session switching preset isolates and recovers')

  // ---- 5. unloading the plugin revokes every restriction ----
  await pluginFiber.dispose()
  assert.deepEqual(
    schemaNames(ctx.tools, minimal),
    ['fake_mcp_tool', 'late_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
    'after dispose the global tools are back for the minimal session',
  )
  for (const name of [...GLOBAL_NAMES, 'late_mcp_tool']) {
    assert.notEqual(lookupExec(name, minimal), undefined, `${name} is executable again`)
  }
  console.log('ok - disposing the plugin lifts every restriction')

  // Nothing else was touched: no tool of its own, no prompt section.
  assert.equal(ctx.tools.get('tool-isolation'), undefined, 'the plugin registers no tool')
  assert.equal(ctx.tools.get('dsh-tool-isolation'), undefined, 'under any name')

  await ctx.fiber.dispose()
}

// ---- 6. extraAllow and extraDeny, against the live registry --------------

{
  // Each config gets its own boot: the real registry *intersects* restrictions
  // per scope, so a second coincident row could only narrow further. A fresh
  // world is what proves what one config alone produces.
  const { ctx } = await boot({ extraAllow: ['fake_mcp_tool'], extraDeny: ['read_image'] })
  const minimal = await createAgent(ctx, 'iso-config', 'minimal')

  assert.deepEqual(
    schemaNames(ctx.tools, minimal),
    ['fake_mcp_tool', 'pwsh'],
    'extraAllow opens a global tool and extraDeny closes a preset one',
  )
  const lookupConfigExec = (name, scope) => typeof ctx.tools.executable === 'function'
    ? ctx.tools.executable(name, scope)
    : ctx.tools.get(name, scope)
  assert.notEqual(lookupConfigExec('fake_mcp_tool', minimal), undefined, 'the allowed global tool really executes')
  assert.equal(lookupConfigExec('read_image', minimal), undefined, 'the denied preset tool really stops executing')
  assert.equal(lookupConfigExec('set_working_directory', minimal), undefined, 'an unlisted global tool stays masked')
  console.log('ok - extraAllow and extraDeny reshape the whitelist')
  await ctx.fiber.dispose()
}

// ---- 7. an unknown extraAllow name is harmless ---------------------------

{
  // `tools.restrict()` throws on a name it cannot restrict, so the plugin must
  // filter first; a row like this activates instead of failing.
  const { ctx } = await boot({ extraAllow: ['a_name_nothing_registered'] })
  const minimal = await createAgent(ctx, 'iso-unknown', 'minimal')
  assert.deepEqual(schemaNames(ctx.tools, minimal), ['pwsh', 'read_image'])
  await ctx.fiber.dispose()
  console.log('ok - an unknown extraAllow name does not break activation')
}

// ---- 8. a row that names another preset leaves every session alone ------

{
  const { ctx } = await boot({ presets: ['freehand'] })
  const minimal = await createAgent(ctx, 'iso-none', 'minimal')
  assert.deepEqual(
    schemaNames(ctx.tools, minimal),
    ['fake_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
    'a minimal session is untouched when the row names a different preset',
  )
  await ctx.fiber.dispose()
  console.log('ok - a row configured for another preset does nothing')
}

// ---- 9. the real `minimal` row shape: a grouped, isolated shell row ------

{
  // The shipped `minimal` preset registers its shell from inside a
  // `cordis:group` row carrying `isolate: { terminals: true }`. Isolation
  // redirects *services*, never the tool registry, so the registration still
  // lands in the preset's own layer — which is what makes the plugin keep it.
  const { ctx } = await boot()
  await ctx.agentPresets.register({
    id: 'grouped',
    plugins: [
      {
        id: 'persistent-shell',
        name: 'cordis:group',
        group: true,
        isolate: { terminals: true },
        config: [
          { id: 'tool-pwsh', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'pwsh' } },
          { id: 'tool-read-image', name: join(here, 'fixtures', 'tool.mjs'), config: { name: 'read_image' } },
        ],
      },
    ],
  })
  const grouped = await createAgent(ctx, 'iso-grouped', 'grouped')
  // `grouped` is not in the default `presets` list, so this session is not
  // restricted; the point here is that the row shape itself registers into the
  // preset layer, which is what the isolation relies on.
  assert.deepEqual(
    schemaNames(ctx.tools, grouped),
    ['fake_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
  )
  assert.notEqual(ctx.tools.get('pwsh', grouped), ctx.tools.get('pwsh'), 'the grouped row overrides the global pwsh')

  // Now isolate that preset and confirm the grouped registrations survive.
  await ctx.agentPresets.select(grouped, 'minimal')
  assert.deepEqual(
    schemaNames(ctx.tools, grouped),
    ['pwsh', 'read_image'],
    'a grouped, isolated preset row keeps its tools under the whitelist',
  )
  const lookupGroupedExec = (name, scope) => typeof ctx.tools.executable === 'function'
    ? ctx.tools.executable(name, scope)
    : ctx.tools.get(name, scope)
  assert.notEqual(lookupGroupedExec('pwsh', grouped), undefined, 'and the shell is still executable')
  await ctx.fiber.dispose()
  console.log('ok - a grouped, isolated preset row keeps its own tools')
}

console.log('\nall live tool-isolation integration checks passed')
process.exit(0)
