/**
 * Unit tests for `dsh-tool-isolation`.
 *
 * The plugin has two halves. `lib/isolation.js` is pure and is tested directly.
 * The plugin body only orchestrates five lifecycle moments around two DSH
 * calls — `tools.view(scope)` and `agent.ctx.tools.restrict({ allow })` — so
 * those two are modeled here by `FakeTools`, which reproduces the parts of
 * `ToolsService` the plugin actually depends on:
 *
 *  - `restrictableNames` is collected *before* the viewing scope's own
 *    restrictions are applied, so a masked name stays readable;
 *  - a definition resolves through the scope's layers (global, presets,
 *    agent-local), a nearer layer shadowing a farther one;
 *  - `restrict()` throws on a name outside `restrictableNames`, exactly as the
 *    real service does, so a test can prove unknown names never reach it;
 *  - a call in flight is refused, which is what `restrict()` does when it has
 *    no scoped context to write into.
 *
 * The real service's own behavior is exercised separately by
 * `test/session.integration.mjs` against the live Desktop runtime.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_PRESETS,
  computeAllow,
  isPresetOwnedDefinition,
  isolatesPreset,
  normalizeConfig,
  stringList,
} from '../lib/isolation.js'
import { apply } from '../index.js'

// ---- the pure arithmetic -------------------------------------------------

test('stringList trims, drops empties and non-strings, and keeps order', () => {
  assert.deepEqual(stringList(undefined), [])
  assert.deepEqual(stringList(null), [])
  assert.deepEqual(stringList('  pwsh  '), ['pwsh'])
  assert.deepEqual(stringList(['b', 'a', ' b ', '', 42, null, 'a']), ['b', 'a'])
})

test('normalizeConfig defaults presets to minimal', () => {
  assert.deepEqual(normalizeConfig(undefined).presets, [...DEFAULT_PRESETS])
  assert.deepEqual(normalizeConfig({}).presets, ['minimal'])
  assert.deepEqual(normalizeConfig(null).presets, ['minimal'])
  assert.deepEqual(normalizeConfig({ presets: ['  '] }).presets, ['minimal'])
  assert.deepEqual(normalizeConfig({ extraAllow: ['x'], extraDeny: ['y'] }), {
    presets: ['minimal'],
    extraAllow: ['x'],
    extraDeny: ['y'],
  })
})

test('an explicitly empty presets list isolates nothing', () => {
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, [])
  assert.equal(isolatesPreset(normalizeConfig({ presets: [] }), 'minimal'), false)
})

test('isolatesPreset matches exactly and never on a missing preset', () => {
  const config = normalizeConfig({ presets: ['minimal', 'freehand'] })
  assert.equal(isolatesPreset(config, 'minimal'), true)
  assert.equal(isolatesPreset(config, 'freehand'), true)
  assert.equal(isolatesPreset(config, 'standard'), false)
  assert.equal(isolatesPreset(config, undefined), false)
  assert.equal(isolatesPreset(config, ''), false)
  // A prefixed id is a different preset, not a shorter one.
  assert.equal(isolatesPreset(config, 'mini'), false)
})

test('isPresetOwnedDefinition is an identity test, not a name test', () => {
  const globalDefinition = { name: 'read_image' }
  const presetDefinition = { name: 'read_image' }
  assert.equal(isPresetOwnedDefinition(presetDefinition, globalDefinition), true)
  assert.equal(isPresetOwnedDefinition(globalDefinition, globalDefinition), false)
  // Masked away by an earlier restriction: absent, so not the preset's own.
  assert.equal(isPresetOwnedDefinition(undefined, globalDefinition), false)
})

test('computeAllow keeps preset-owned names, adds known extras, drops denies', () => {
  const restrictable = new Set(['pwsh', 'read_image', 'fake_mcp_tool', 'set_working_directory'])
  const owned = new Set(['pwsh', 'read_image'])
  const allow = computeAllow(restrictable, name => owned.has(name), {
    presets: ['minimal'],
    extraAllow: ['fake_mcp_tool', 'never_loaded'],
    extraDeny: [],
  })
  assert.deepEqual(allow, ['fake_mcp_tool', 'pwsh', 'read_image'])
})

test('computeAllow applies extraDeny after extraAllow', () => {
  const restrictable = new Set(['pwsh', 'read_image'])
  const allow = computeAllow(restrictable, () => true, {
    presets: ['minimal'],
    extraAllow: ['read_image'],
    extraDeny: ['read_image'],
  })
  assert.deepEqual(allow, ['pwsh'])
})

test('computeAllow never emits an unknown name and tolerates an empty allow', () => {
  const restrictable = new Set(['pwsh'])
  assert.deepEqual(
    computeAllow(restrictable, () => false, { presets: ['minimal'], extraAllow: ['ghost'], extraDeny: [] }),
    [],
  )
  assert.deepEqual(
    computeAllow(restrictable, name => name === 'pwsh', { presets: ['minimal'], extraAllow: [], extraDeny: ['pwsh'] }),
    [],
  )
})

// ---- the fake registry ---------------------------------------------------

/**
 * One tool name's definitions in one layer.
 * @typedef {Map<string, object>} Layer
 */

/**
 * A minimal stand-in for `ToolsService`.
 *
 * Layers are keyed by an opaque scope object. The chain is `agent → preset →
 * global`, nearer overriding farther, which is the same resolution order the
 * real `view()` performs.
 */
class FakeTools {
  /** @type {Map<string, Layer>} */
  layers = new Map()
  /** @type {Map<object, object>} */
  parents = new Map()
  /** @type {Set<(layerParent: object | undefined) => void>} */
  restrictions = new Set()
  /** The layer this instance is called "from", i.e. the agent being restricted. */
  scope = undefined
  /** Names `restrict()` was called with, in call order. */
  calls = []

  /**
   * Register a definition in a layer.
   * @param {object | undefined} layer - the scope key; `undefined` is global.
   * @param {string} name - the tool name.
   * @returns {object} the definition.
   */
  provide(layer, name) {
    let table = this.layers.get(layer)
    if (table === undefined) {
      table = new Map()
      this.layers.set(layer, table)
    }
    const definition = { name, owner: layer }
    table.set(name, definition)
    return definition
  }

  /**
   * Remove a definition, as a tool plugin unloading would.
   * @param {object | undefined} layer - the scope key.
   * @param {string} name - the tool name.
   * @returns {void}
   */
  withdraw(layer, name) {
    this.layers.get(layer)?.delete(name)
  }

  /**
   * Link a scope to its enclosing scope.
   * @param {object} child - the nearer scope.
   * @param {object | undefined} parent - its parent; `undefined` stops at global.
   * @returns {void}
   */
  link(child, parent) {
    this.parents.set(child, parent)
  }

  /**
   * Move a scope to another preset revision, as `bindings[k].parent.rebind()`
   * does when a blank session switches preset.
   * @param {object} child - the agent scope.
   * @param {object} parent - the new preset scope.
   * @returns {void}
   */
  relink(child, parent) {
    this.parents.set(child, parent)
  }

  /** @param {object} scope - the scope key. @returns {object[]} its chain, farthest first. */
  chain(scope) {
    const chain = []
    for (let cursor = scope; cursor !== undefined; cursor = this.parents.get(cursor)) chain.push(cursor)
    return chain.reverse()
  }

  /**
   * The real `view()`: restrictable names before this scope's own filters.
   * @param {object} scope - the viewing scope.
   * @returns {{restrictableNames: Set<string>}} the subset the plugin reads.
   */
  view(scope) {
    const own = this.layers.get(scope)
    const inherited = new Map(this.layers.get(undefined) ?? [])
    for (const layer of this.chain(scope)) {
      if (layer === scope) continue
      for (const [name, definition] of this.layers.get(layer) ?? []) inherited.set(name, definition)
    }
    return {
      restrictableNames: new Set(inherited.keys()),
      own,
    }
  }

  /**
   * The real `get(name, scope)`: nearer layers win, and the scope's own
   * inherited restrictions hide a name.
   * @param {string} name - the tool name.
   * @param {object} [scope] - the viewing scope; omitted is the global view.
   * @returns {object | undefined} the resolved definition.
   */
  get(name, scope) {
    if (scope === undefined) return this.layers.get(undefined)?.get(name)
    for (const filter of this.restrictions.values()) {
      if (filter.scope === scope && filter.allow !== undefined && !filter.allow.has(name)) return undefined
    }
    const own = this.layers.get(scope)?.get(name)
    if (own !== undefined) return own
    let found
    for (const layer of this.chain(scope)) found = this.layers.get(layer)?.get(name) ?? found
    return found ?? this.layers.get(undefined)?.get(name)
  }

  /**
   * The real `restrict(filter)`, including its failure modes.
   * @param {{allow?: string[], deny?: string[]}} filter - the restriction.
   * @returns {() => void} its disposer.
   */
  restrict(filter) {
    if (this.scope === undefined) {
      throw new Error('tools.restrict() requires a scoped context (agent.ctx)')
    }
    const known = typeof this.names === 'function'
      ? this.names(this.scope).restrictable
      : this.view(this.scope).restrictableNames
    const unknown = [...filter.allow ?? [], ...filter.deny ?? []].filter(name => !known.has(name))
    if (unknown.length > 0) throw new Error(`unknown global tool ${unknown.join(', ')}`)
    this.calls.push({ scope: this.scope, ...filter })
    const entry = { scope: this.scope, allow: filter.allow === undefined ? undefined : new Set(filter.allow) }
    this.restrictions.add(entry)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.restrictions.delete(entry)
    }
  }
}

/**
 * A registrant context recording what the plugin subscribes to.
 *
 * `listeners` is keyed by event name, so a test can dispatch one event the way
 * Cordis would and observe the plugin's reaction.
 */
class FakeContext {
  /** @type {Map<string, Function[]>} */
  listeners = new Map()
  /** @type {Map<string, object>} live agents, in registration order. */
  live = new Map()
  /** @type {object} the agent registry (`ctx.agents`) the plugin resolves. */
  agents = {
    list: () => [...this.live.values()],
    get: id => this.live.get(id),
  }
  /** @type {(() => void)[]} teardown callbacks, reverse order. */
  effects = []
  /** @type {string[]} diagnostics. */
  warnings = []
  /** The Cordis logger surface the plugin writes diagnostics through. */
  logger = {
    warn: message => {
      this.warnings.push(String(message))
    },
  }
  /** @type {object} the tool service the plugin resolves. */
  tools
  /** @type {object} the session projection service. */
  sessionProjections = {
    snapshot: () => ({ asOfSeq: 0, values: {} }),
  }
  /** @type {object | undefined} the optional preset registry. */
  agentPresets

  /**
   * @param {object} tools - the tool service to hand out.
   */
  constructor(tools) {
    this.tools = tools
  }

  /** @param {string} key - a service name. @returns {unknown} the service, if any. */
  get(key) {
    if (key === 'tools') return this.tools
    if (key === 'agents') return this.agents
    if (key === 'sessionProjections') return this.sessionProjections
    if (key === 'agentPresets') return this.agentPresets
    return undefined
  }

  /**
   * Subscribe, as `ctx.on` does.
   * @param {string} event - the event name.
   * @param {Function} listener - the callback.
   * @returns {() => void} its disposer.
   */
  on(event, listener) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return () => {
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    }
  }

  /**
   * Register a teardown callback, as `ctx.effect` does.
   * @param {() => (() => void)} body - the effect body.
   * @returns {() => void} its disposer.
   */
  effect(body) {
    const dispose = body()
    this.effects.push(dispose)
    return () => {
      const index = this.effects.indexOf(dispose)
      if (index >= 0) this.effects.splice(index, 1)
      dispose()
    }
  }

  /**
   * Dispatch one event to the recorded listeners.
   * @param {string} event - the event name.
   * @param {...unknown} args - its arguments.
   * @returns {void}
   */
  emit(event, ...args) {
    for (const listener of [...this.listeners.get(event) ?? []]) listener(...args)
  }

  /** @param {object} agent - an agent to register. @returns {object} the same agent. */
  register(agent) {
    this.live.set(agent.id, agent)
    return agent
  }

  /** @returns {void} run every recorded teardown, newest first. */
  dispose() {
    for (const dispose of [...this.effects].reverse()) dispose()
    this.effects = []
  }
}

/**
 * Build one live-looking agent bound to a fake scope.
 *
 * DSH mints an agent's scope with `createScope(loopCtx, agent)`, so the agent
 * object *is* the scope key: `tools.view(agent)` and `scopeOf(agent.ctx)`
 * address the same layer. The fake reproduces that identity.
 * @param {object} tools - the tool service.
 * @param {string} id - the agent id.
 * @param {object} [parent] - the scope its preset occupies.
 * @returns {object} the agent.
 */
function makeAgent(tools, id, parent) {
  const agent = { id, session: { id }, ctx: {} }
  if (parent !== undefined) tools.link(agent, parent)
  Object.defineProperty(agent.ctx, 'tools', {
    value: {
      restrict: filter => {
        const previous = tools.scope
        tools.scope = agent
        try {
          return tools.restrict(filter)
        } finally {
          tools.scope = previous
        }
      },
    },
  })
  return agent
}

/**
 * Build a world: one preset layer, one global layer, two agents.
 * @param {object} [options] - tweaks.
 * @returns {object} the pieces a test needs.
 */
function makeWorld(options = {}) {
  const tools = new FakeTools()
  const ctx = new FakeContext(tools)
  const preset = { kind: 'minimal-preset' }

  // The global layer: built-in and third-party/MCP tools.
  tools.provide(undefined, 'pwsh')
  tools.provide(undefined, 'fake_mcp_tool')
  tools.provide(undefined, 'set_working_directory')

  // The preset layer: its own `pwsh` and `read_image` override the global ones.
  tools.provide(preset, 'pwsh')
  tools.provide(preset, 'read_image')

  const minimal = ctx.register(makeAgent(tools, 'minimal-session', preset))
  const standard = ctx.register(makeAgent(tools, 'standard-session', undefined))

  const presets = new Map([['minimal-session', 'minimal'], ['standard-session', 'standard']])
  ctx.agentPresets = {
    composedPreset(agentCtx) {
      const owner = [...ctx.live.values()].find(candidate => candidate.ctx === agentCtx)
      return presets.get(owner?.id)
    },
  }
  if (options.noRegistry === true) ctx.agentPresets = undefined

  return { tools, ctx, preset, minimal, standard, presets }
}

/** @param {object} tools - the fake registry. @returns {string[]} the names a scope sees. */
function visibleNames(tools, scope) {
  const names = new Set()
  for (const layer of tools.chain(scope)) for (const name of tools.layers.get(layer)?.keys() ?? []) names.add(name)
  for (const name of tools.layers.get(undefined)?.keys() ?? []) names.add(name)
  return [...names].filter(name => tools.get(name, scope) !== undefined).sort()
}

// ---- the plugin body -----------------------------------------------------

test('minimal keeps only its own tools; standard is untouched', () => {
  const world = makeWorld()
  apply(world.ctx, {})

  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])
  assert.deepEqual(
    visibleNames(world.tools, world.standard),
    ['fake_mcp_tool', 'pwsh', 'set_working_directory'],
    'a preset the config does not name is never restricted',
  )
  assert.equal(world.tools.calls.length, 1, 'exactly one restriction was installed')
  assert.deepEqual(world.tools.calls[0].allow, ['pwsh', 'read_image'])
})

test('extraAllow opens a global tool, extraDeny closes a preset one', () => {
  const world = makeWorld()
  apply(world.ctx, { extraAllow: ['fake_mcp_tool'], extraDeny: ['read_image'] })

  assert.deepEqual(visibleNames(world.tools, world.minimal), ['fake_mcp_tool', 'pwsh'])
})

test('an unknown extraAllow name never reaches restrict()', () => {
  const world = makeWorld()
  // `restrict()` throws on a name outside restrictableNames; the plugin must
  // filter first, so this call succeeds instead of failing activation.
  assert.doesNotThrow(() => apply(world.ctx, { extraAllow: ['never_loaded_tool'] }))
  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])
})

test('a later global tool is masked, including a late MCP connection', () => {
  const world = makeWorld()
  apply(world.ctx, {})

  // The MCP server connects after the session was already isolated.
  world.tools.provide(undefined, 'late_mcp_tool')
  world.ctx.emit('tools/change')

  assert.equal(world.tools.get('late_mcp_tool', world.minimal), undefined, 'hidden from the model schema')
  assert.notEqual(world.tools.get('late_mcp_tool', world.standard), undefined, 'still visible to standard')
  // The whitelist was not rebuilt with the new name: a whitelist need not know it.
  assert.deepEqual(world.tools.calls.at(-1).allow, ['pwsh', 'read_image'])
})

test('a preset tool that loads after the restriction is kept', () => {
  const world = makeWorld()
  apply(world.ctx, {})
  assert.deepEqual(world.tools.calls.at(-1).allow, ['pwsh', 'read_image'])

  // A preset row mounts later and registers another tool of its own.
  world.tools.provide(world.preset, 'read')
  world.ctx.emit('tools/change')

  assert.deepEqual(world.tools.calls.at(-1).allow, ['pwsh', 'read', 'read_image'])
  assert.notEqual(world.tools.get('read', world.minimal), undefined)
})

test('tools/change caused by our own restrict() does not recurse', () => {
  const tools = new FakeTools()
  const ctx = new FakeContext(tools)
  const preset = { kind: 'minimal-preset' }
  tools.provide(undefined, 'pwsh')
  tools.provide(undefined, 'fake_mcp_tool')
  tools.provide(preset, 'pwsh')
  const agent = ctx.register(makeAgent(tools, 'minimal-session', preset))
  ctx.agentPresets = { composedPreset: () => 'minimal' }

  // The real service emits `tools/change` from inside `restrict()`. Reproduce
  // that exactly: if the listener did not guard itself, this recurses until
  // the stack overflows.
  const restrict = agent.ctx.tools.restrict
  agent.ctx.tools.restrict = filter => {
    const dispose = restrict(filter)
    ctx.emit('tools/change')
    return dispose
  }

  apply(ctx, {})
  assert.equal(tools.calls.length, 1, 'one restriction, not a cascade')
  assert.equal(ctx.warnings.length, 0)
})

test('a genuine registration during a pass is picked up', () => {
  const tools = new FakeTools()
  const ctx = new FakeContext(tools)
  const preset = { kind: 'minimal-preset' }
  tools.provide(undefined, 'pwsh')
  tools.provide(preset, 'pwsh')
  const agent = ctx.register(makeAgent(tools, 'minimal-session', preset))
  ctx.agentPresets = { composedPreset: () => 'minimal' }

  let first = true
  const restrict = agent.ctx.tools.restrict
  agent.ctx.tools.restrict = filter => {
    const dispose = restrict(filter)
    if (first) {
      first = false
      // A preset row registers its own tool inside the same synchronous pass.
      tools.provide(preset, 'read_image')
    }
    return dispose
  }

  apply(ctx, {})
  assert.deepEqual(tools.calls.at(-1).allow, ['pwsh', 'read_image'], 'the late preset tool is not dropped')
})

test('a restriction that cannot be installed leaves the agent usable', () => {
  const tools = new FakeTools()
  const ctx = new FakeContext(tools)
  const preset = { kind: 'minimal-preset' }
  tools.provide(undefined, 'pwsh')
  tools.provide(preset, 'pwsh')
  const agent = ctx.register(makeAgent(tools, 'minimal-session', preset))
  ctx.agentPresets = { composedPreset: () => 'minimal' }

  agent.ctx.tools.restrict = () => {
    throw new Error('scope unloaded')
  }
  assert.doesNotThrow(() => apply(ctx, {}))
  assert.match(ctx.warnings.join('\n'), /scope unloaded/)
})

test('switching preset applies and lifts the restriction', () => {
  const world = makeWorld()
  apply(world.ctx, {})
  assert.equal(world.tools.restrictions.size, 1, 'only the minimal session is restricted')

  // standard → minimal on a blank session: the agent's scope is rebound from
  // its old preset layer to the minimal one, and the tools arrive with it.
  world.presets.set('standard-session', 'minimal')
  world.tools.relink(world.standard, world.preset)
  world.ctx.emit('agent-preset/selected', 'standard-session')
  assert.deepEqual(visibleNames(world.tools, world.standard), ['pwsh', 'read_image'])

  // minimal → standard: the scope returns to the global layer and the
  // restriction is lifted, so the global tools are visible again.
  world.presets.set('standard-session', 'standard')
  world.tools.relink(world.standard, undefined)
  world.ctx.emit('agent-preset/selected', 'standard-session')
  assert.deepEqual(
    visibleNames(world.tools, world.standard),
    ['fake_mcp_tool', 'pwsh', 'set_working_directory'],
  )
})

test('the durable session event also drives a preset switch', () => {
  const world = makeWorld()
  apply(world.ctx, {})
  world.presets.set('standard-session', 'minimal')
  world.tools.relink(world.standard, world.preset)
  world.ctx.emit('session/event', { id: 'standard-session' }, { type: 'agent-preset/selected', data: { agentPreset: 'minimal' } })
  assert.deepEqual(visibleNames(world.tools, world.standard), ['pwsh', 'read_image'])
})

test('a newly created agent is isolated on agent/created', () => {
  const world = makeWorld()
  apply(world.ctx, {})

  const late = world.ctx.register(makeAgent(world.tools, 'late-session', world.preset))
  world.presets.set('late-session', 'minimal')
  world.ctx.emit('agent/created', { agent: late })

  assert.deepEqual(visibleNames(world.tools, late), ['pwsh', 'read_image'])
})

test('disposing an agent releases its restriction', () => {
  const world = makeWorld()
  apply(world.ctx, {})
  assert.equal(world.tools.restrictions.size, 1)

  world.ctx.emit('agent/disposed', { agent: world.minimal })
  assert.equal(world.tools.restrictions.size, 0, 'the restriction was lifted')
  assert.equal(world.tools.calls.length, 1, 'and not recomputed')
})

test('unloading the plugin revokes every restriction it installed', () => {
  const world = makeWorld()
  apply(world.ctx, {})
  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])

  world.ctx.dispose()

  assert.equal(world.tools.restrictions.size, 0)
  // The global tools are visible again; the preset's own `read_image` never
  // depended on the whitelist and is still there.
  assert.deepEqual(
    visibleNames(world.tools, world.minimal),
    ['fake_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
    'the global tools are back',
  )
  assert.notEqual(world.tools.get('fake_mcp_tool', world.minimal), undefined)
})

test('without a preset registry the session projection decides', () => {
  const world = makeWorld({ noRegistry: true })
  world.ctx.sessionProjections = {
    snapshot: (session, keys) => {
      assert.deepEqual(keys, ['agentPreset'])
      const preset = world.presets.get(session.id)
      return { asOfSeq: 0, values: preset === undefined ? {} : { agentPreset: preset } }
    },
  }
  apply(world.ctx, {})

  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])
  assert.deepEqual(
    visibleNames(world.tools, world.standard),
    ['fake_mcp_tool', 'pwsh', 'set_working_directory'],
    'the standard session was not named, so it is untouched',
  )
})

test('a preset registry that throws falls back to the projection', () => {
  const world = makeWorld()
  world.ctx.agentPresets = {
    composedPreset() {
      throw new Error('no preset in this composition')
    },
  }
  world.ctx.sessionProjections = {
    snapshot: () => ({ asOfSeq: 0, values: { agentPreset: 'minimal' } }),
  }
  apply(world.ctx, {})
  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])
})

test('the row config names other presets, so minimal is left alone', () => {
  const world = makeWorld()
  apply(world.ctx, { presets: ['freehand'] })
  assert.equal(world.tools.calls.length, 0)
  assert.deepEqual(
    visibleNames(world.tools, world.minimal),
    ['fake_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
  )
})

test('DSH 0.2.3-alpha.4 API (names + registered) isolates minimal without view()/definitions()', () => {
  const world = makeWorld()
  const origView = world.tools.view.bind(world.tools)
  // Simulate DSH 0.2.3-alpha.4 ToolsService: `names()` and `registered()` replace `view()` / `definitions()`.
  world.tools.names = scope => {
    const restrictable = origView(scope).restrictableNames
    return { restrictable, known: new Set(restrictable) }
  }
  world.tools.registered = (name, scope) => world.tools.get(name, scope)
  world.tools.view = undefined

  apply(world.ctx, {})

  assert.equal(world.tools.calls.length, 1)
  assert.deepEqual(world.tools.calls[0].allow, ['pwsh', 'read_image'])
  assert.deepEqual(visibleNames(world.tools, world.minimal), ['pwsh', 'read_image'])
  assert.deepEqual(
    visibleNames(world.tools, world.standard),
    ['fake_mcp_tool', 'pwsh', 'set_working_directory'],
  )
})

test('registered() is preferred over get() so PTC or pre-root scopes still classify preset tools', () => {
  const world = makeWorld()
  const baseGet = world.tools.get.bind(world.tools)
  world.tools.names = scope => ({ restrictable: world.tools.view(scope).restrictableNames })
  world.tools.registered = (name, scope) => baseGet(name, scope)
  // Simulate a PTC root or early-boot state where `tools.get()` throws or hides registered tools.
  world.tools.get = () => {
    throw new Error('The selected tool registry is unavailable')
  }

  assert.doesNotThrow(() => apply(world.ctx, {}))
  assert.equal(world.ctx.warnings.length, 0)
  assert.deepEqual(world.tools.calls[0].allow, ['pwsh', 'read_image'])
})

test('DSH 0.4.0 getRegistration() is preferred over registered() and get()', () => {
  const world = makeWorld()
  const baseGet = world.tools.get.bind(world.tools)
  world.tools.names = scope => ({ restrictable: world.tools.view(scope).restrictableNames })
  world.tools.getRegistration = (name, scope) => baseGet(name, scope)
  world.tools.registered = () => {
    throw new Error('legacy registered() should not be called when getRegistration() exists')
  }
  world.tools.get = () => {
    throw new Error('The selected tool registry is unavailable')
  }

  assert.doesNotThrow(() => apply(world.ctx, {}))
  assert.equal(world.ctx.warnings.length, 0)
  assert.deepEqual(world.tools.calls[0].allow, ['pwsh', 'read_image'])
})

test('unsupported ToolsService API fails open instead of wiping preset tools with allow: []', () => {
  const world = makeWorld()
  // Remove every known introspection method to simulate a breaking future ToolsService shape.
  world.tools.names = undefined
  world.tools.view = undefined
  world.tools.getAll = undefined
  world.tools.definitions = undefined

  assert.doesNotThrow(() => apply(world.ctx, {}))
  assert.equal(world.tools.calls.length, 0, 'restrict({ allow: [] }) must not be installed')
  assert.match(world.ctx.warnings.join('\n'), /unsupported ToolsService API/)
  assert.deepEqual(
    visibleNames(world.tools, world.minimal),
    ['fake_mcp_tool', 'pwsh', 'read_image', 'set_working_directory'],
  )
})
