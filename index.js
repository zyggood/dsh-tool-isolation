/**
 * `dsh-tool-isolation` — narrows the tool surface of chosen agent presets.
 *
 * A DSH tool registry resolves each agent's tools by walking its scope chain:
 * everything registered at the Host/global layer (the built-in tools, and every
 * third-party or MCP plugin that mounted a tool globally) is *inherited* by
 * every session, above whatever the session's agent preset declares for
 * itself. A preset that wants one shell and nothing else therefore still ends
 * up offering the model the whole global catalogue.
 *
 * This plugin closes exactly that gap and nothing else. For a session whose
 * preset is listed in `presets` (default `minimal`) it calls
 * `agent.ctx.tools.restrict({ allow })` on the **agent's own scope**, where
 * `allow` is the preset's own tools plus any configured extras. At that scope
 * the restriction intersects only the inherited names, so:
 *
 * - the preset's own registrations stay visible — they are named in `allow`;
 * - every globally inherited tool — including an MCP server that connects
 *   *after* the session started — is both hidden from the model schema and
 *   refused at execution.
 *
 * The allow list is a whitelist precisely so unknown future arrivals are
 * masked without naming them. It is applied on the agent rather than on the
 * preset layer because a preset-layer `allow` would either strip the preset's
 * own tools (they are *inherited* from the agent's point of view, so the same
 * filter applies to them) or demand global names this deployment may not have.
 *
 * It registers no tool, creates no preset, edits no preset, changes no prompt
 * or persona, rewrites no context, and does nothing at all to sessions of any
 * preset it was not asked to isolate.
 *
 * State lives in a `Map` keyed by the live agent, and every restriction is
 * disposed when the agent's preset stops matching, the agent leaves the
 * registry, or the plugin unloads.
 *
 * @module dsh-tool-isolation
 */

import {
  computeAllow,
  isPresetOwnedDefinition,
  isolatesPreset,
  normalizeConfig,
} from './lib/isolation.js'

/** Loader diagnostic name. */
export const name = 'tool-isolation'

/**
 * Services this row needs.
 *
 * `tools`, `agents`, and `sessionProjections` are mounted by
 * `@deepseek-ai/dsh-base`, so the row activates in any profile that composes
 * the base bundle. `agentPresets` is deliberately absent: it is read through
 * `ctx.get('agentPresets')` so the row also works in a minimal embedder that
 * has no preset registry at all.
 */
export const inject = ['tools', 'agents', 'sessionProjections']

/**
 * How many times one refresh pass may repeat because the tool table changed
 * underneath it. A pass that keeps being interrupted is logged and dropped
 * rather than retried forever.
 */
const MAX_PASS_ROUNDS = 8

// No `Config` export: a row without a declared schema receives its raw config
// untouched, and this plugin validates the three fields it knows itself
// (`presets`, `extraAllow`, `extraDeny`). A plain JSON Schema here would make
// Cordis call `.validate` on it and fail activation.

/**
 * One agent's isolated state.
 * @typedef {object} AgentRecord
 * @property {(() => void) | undefined} dispose - the restriction's own disposer.
 */

/**
 * The plugin body.
 * @param {object} ctx - registrant context.
 * @param {unknown} rawConfig - the row's `config`, as the Loader parsed it.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  /**
   * Per-agent restrictions, keyed by the live agent object.
   * @type {Map<object, AgentRecord>}
   */
  const records = new Map()

  /** True while this plugin is the one writing, so its own writes are ignored. */
  let applying = false

  /**
   * Resolve the preset a live agent runs.
   *
   * The registry is authoritative when present; the durable session projection
   * is the fallback, and it is what a preset-free composition still has. Both
   * are read defensively: a session that has not recorded a selection yet
   * simply has no preset.
   * @param {object} agent - the live agent.
   * @returns {string | undefined} its preset id.
   */
  function presetOf(agent) {
    const presets = ctx.get('agentPresets')
    if (presets !== undefined && typeof presets.composedPreset === 'function') {
      try {
        const composed = presets.composedPreset(agent.ctx)
        if (typeof composed === 'string' && composed !== '') return composed
      } catch {
        // A preset-free composition throws here; the projection still answers.
      }
    }
    try {
      const values = ctx.sessionProjections.snapshot(agent.session, ['agentPreset'])?.values
      const projected = values?.agentPreset
      if (typeof projected === 'string' && projected !== '') return projected
    } catch {
      // No projection registered in this composition.
    }
    return undefined
  }

  /**
   * Release whatever restriction this plugin holds for one agent.
   * @param {AgentRecord} record - its record.
   * @returns {void}
   */
  function release(record) {
    const dispose = record.dispose
    record.dispose = undefined
    if (dispose === undefined) return
    const wasApplying = applying
    applying = true
    try {
      dispose()
    } catch (error) {
      ctx.logger?.warn?.(`tool-isolation: releasing a restriction failed: ${String(error)}`)
    } finally {
      applying = wasApplying
    }
  }

  /**
   * Read one agent's inherited, restrictable names.
   *
   * DSH `0.2.3-alpha.4+` exposes `tools.names(agent).restrictable`, whereas
   * `0.2.3-alpha.2` exposed `tools.view(agent).restrictableNames`. Both collect
   * inherited names before the scope's own restrictions are applied, so a name
   * this plugin masked earlier stays readable. Older or minimal shapes fall
   * back to the global definitions (`tools.getAll()` / `tools.definitions()`).
   * If none of those accessors exist, return `undefined` so the caller fails
   * open instead of silently installing `allow: []` and wiping preset tools.
   * @param {object} tools - the tool service.
   * @param {object} agent - the live agent.
   * @returns {Set<string> | undefined} the names this agent's scope may restrict.
   */
  function restrictableOf(tools, agent) {
    if (typeof tools?.names === 'function') {
      try {
        const names = tools.names(agent)?.restrictable
        if (names instanceof Set) return names
      } catch (error) {
        ctx.logger?.warn?.(`tool-isolation: reading tool names failed: ${String(error)}`)
      }
    }
    if (typeof tools?.view === 'function') {
      try {
        const names = tools.view(agent)?.restrictableNames
        if (names instanceof Set) return names
      } catch (error) {
        ctx.logger?.warn?.(`tool-isolation: reading the tool view failed: ${String(error)}`)
      }
    }
    if (typeof tools?.getAll === 'function') {
      try {
        const names = new Set()
        for (const definition of tools.getAll() ?? []) {
          if (typeof definition?.name === 'string') names.add(definition.name)
        }
        return names
      } catch (error) {
        ctx.logger?.warn?.(`tool-isolation: reading global tools via getAll failed: ${String(error)}`)
      }
    }
    if (typeof tools?.definitions === 'function') {
      const names = new Set()
      for (const definition of tools.definitions() ?? []) {
        if (typeof definition?.name === 'string') names.add(definition.name)
      }
      return names
    }
    return undefined
  }

  /**
   * Resolve one tool definition directly from the scoped layer when available.
   *
   * On DSH `0.4.0+`, `tools.getRegistration(name, scope)` reads the scoped
   * registration layer without routing through the selected root registry, so
   * it keeps working on PTC presets (where `tools.get()` hides tools behind
   * `run_code`) and during early boot before a root registry mounts. On
   * DSH `0.2.3-alpha.4` / `0.3.x`, `tools.registered(name, scope)` serves the
   * same role; on `0.2.3-alpha.2`, `tools.get(name, scope)` is the fallback.
   * @param {object} tools - the tool service.
   * @param {string} toolName - the tool name.
   * @param {object} [scope] - the agent scope; omitted for the global view.
   * @returns {object | undefined} the resolved definition.
   */
  function lookupDefinition(tools, toolName, scope) {
    if (typeof tools?.getRegistration === 'function') {
      return scope === undefined ? tools.getRegistration(toolName) : tools.getRegistration(toolName, scope)
    }
    if (typeof tools?.registered === 'function') {
      return scope === undefined ? tools.registered(toolName) : tools.registered(toolName, scope)
    }
    return scope === undefined ? tools.get(toolName) : tools.get(toolName, scope)
  }

  /**
   * Recompute one agent's restriction and install it when it should exist.
   *
   * The previous restriction is dropped *first*. While it is in force the
   * agent's view hides every global tool it masks, so identity comparison would
   * read a masked global tool as `undefined` and mislabel it as the preset's
   * own. Releasing first exposes the real registrations, and the re-apply
   * happens in the same synchronous turn, so no model step or tool call can
   * observe the agent unisolated.
   * @param {object} agent - the live agent.
   * @returns {boolean} whether the tool table changed during the pass.
   */
  function refresh(agent) {
    let record = records.get(agent)
    if (record === undefined) {
      record = { dispose: undefined }
      records.set(agent, record)
    }
    if (!isolatesPreset(config, presetOf(agent))) {
      release(record)
      return false
    }

    release(record)

    const tools = ctx.get('tools')
    if (tools === undefined) return false
    const restrictableNames = restrictableOf(tools, agent)
    if (restrictableNames === undefined) {
      ctx.logger?.warn?.(
        `tool-isolation: unsupported ToolsService API for agent "${String(agent?.id)}"; skipping restriction to avoid wiping preset tools`,
      )
      return false
    }

    const allow = computeAllow(
      restrictableNames,
      // A name the agent resolves to a *different object* than the global view
      // is registered or overridden at the preset layer, so it is the preset's
      // own tool and must be named in the whitelist to survive the restriction.
      toolName =>
        isPresetOwnedDefinition(
          lookupDefinition(tools, toolName, agent),
          lookupDefinition(tools, toolName),
        ),
      config,
    )

    applying = true
    try {
      record.dispose = agent.ctx.tools.restrict({ allow })
    } catch (error) {
      // A restriction that cannot be installed — a name restricted away after
      // it was read, or a scope that unloaded mid-pass — leaves the agent
      // unisolated rather than half-masked. The next change retries.
      record.dispose = undefined
      ctx.logger?.warn?.(`tool-isolation: restricting agent "${String(agent?.id)}" failed: ${String(error)}`)
    } finally {
      applying = false
    }

    // Anything registered while the pass ran changed the restrictable set, and
    // a late name must still be classified rather than assumed global.
    const after = restrictableOf(tools, agent)
    if (after === undefined) return false
    if (after.size !== restrictableNames.size) return true
    for (const name of after) {
      if (!restrictableNames.has(name)) return true
    }
    return false
  }

  /**
   * Refresh one agent without letting its failure stop the others.
   * @param {object} agent - the live agent.
   * @returns {boolean} whether its tool table changed during the pass.
   */
  function refreshOne(agent) {
    try {
      return refresh(agent)
    } catch (error) {
      ctx.logger?.warn?.(`tool-isolation: refreshing agent "${String(agent?.id)}" failed: ${String(error)}`)
      return false
    }
  }

  /**
   * Refresh every live agent, repeating while a pass observed concurrent
   * registrations. `restrict()` emits `tools/change` itself, so the listener
   * ignores writes made while {@link applying} is set; this loop is what still
   * catches a genuine registration that landed during the pass.
   * @returns {void}
   */
  function pass() {
    for (let round = 0; round < MAX_PASS_ROUNDS; round += 1) {
      let retry = false
      for (const agent of ctx.agents.list()) {
        if (refreshOne(agent)) retry = true
      }
      if (!retry) return
    }
    ctx.logger?.warn?.('tool-isolation: tool registrations kept changing during a refresh; the last computed allow list stays in place')
  }

  // ---- coverage: every moment a preset can matter -------------------------

  // 1. Agents that already exist when this row mounts.
  pass()

  // 2. Agents created while it is mounted. `agent/created` fires after the
  //    preset finished mounting its rows, so `composedPreset()` already answers.
  ctx.on('agent/created', ({ agent }) => {
    if (agent === undefined) return
    refreshOne(agent)
  })

  // 3. A blank session switching preset: recompute so `standard → minimal`
  //    starts isolating and `minimal → standard` lifts the restriction.
  const onPresetSelected = sessionId => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    refreshOne(agent)
  }
  ctx.on('agent-preset/selected', onPresetSelected)
  // The registry relays that event, but a composition without the registry
  // still appends the durable selection, so the log is watched as well.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'agent-preset/selected') return
    onPresetSelected(session?.id)
  })

  // 4. The tool table changed: a global tool appeared (a late MCP connection),
  //    a preset tool finished loading, or a name in the config became real.
  ctx.on('tools/change', () => {
    if (applying) return
    pass()
  })

  // 5. The agent left the registry: forget it and let go of its restriction.
  ctx.on('agent/disposed', ({ agent }) => {
    const record = records.get(agent)
    if (record === undefined) return
    records.delete(agent)
    release(record)
  })

  // Plugin unload: lift every restriction this row installed. Registering this
  // final effect last means it runs first on teardown, while `records`, the
  // agent registry, and the tool service are still readable.
  ctx.effect(() => () => {
    for (const record of records.values()) release(record)
    records.clear()
  }, 'tool-isolation.restrictions')
}
