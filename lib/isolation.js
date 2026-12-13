/**
 * Pure configuration normalization and allow-list arithmetic.
 *
 * Nothing here imports DSH. The plugin reads the tool registry, decides which
 * names are the preset's own, and this module turns that decision plus the
 * user's config into the exact `allow` array handed to
 * `agent.ctx.tools.restrict()`. Keeping the arithmetic pure is what makes the
 * merge rules testable without a live session.
 *
 * @module dsh-tool-isolation/lib/isolation
 */

/** Presets isolated when the row config does not say otherwise. */
export const DEFAULT_PRESETS = Object.freeze(['minimal'])

/**
 * Read a config field as a list of non-empty, trimmed strings.
 *
 * A row's `config` arrives as parsed YAML, so a hand-edited value may be a
 * scalar, a list, or missing. Anything that is not a string is dropped rather
 * than stringified: a tool named `undefined` would only produce a confusing
 * `unknown global tool` error later.
 *
 * @param value - the raw field.
 * @returns the usable entries, in declaration order, without duplicates.
 */
export function stringList(value) {
  if (value === undefined || value === null) return []
  const entries = Array.isArray(value) ? value : [value]
  const seen = new Set()
  const result = []
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    const name = entry.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}

/**
 * Normalize a row's raw config.
 *
 * `presets` has three distinct shapes and they must not be conflated:
 *
 * - absent or not a list — the row ships to isolate {@link DEFAULT_PRESETS},
 *   and a typo in the key must not silently turn the plugin into a no-op;
 * - an empty list — an explicit "isolate nothing", honored as written;
 * - a non-empty list where no entry is a usable string — every declaration was
 *   junk, so it falls back rather than quietly disabling isolation.
 *
 * @param raw - the row's `config`, as the Loader parsed it.
 * @returns the three normalized fields.
 */
export function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const declared = Array.isArray(config.presets)
  const presets = stringList(config.presets)
  let resolved
  if (!declared) resolved = [...DEFAULT_PRESETS]
  else if (config.presets.length === 0) resolved = []
  else resolved = presets.length > 0 ? presets : [...DEFAULT_PRESETS]
  return {
    presets: resolved,
    extraAllow: stringList(config.extraAllow),
    extraDeny: stringList(config.extraDeny),
  }
}

/**
 * Whether a preset id is one this plugin isolates.
 * @param config - a normalized config.
 * @param preset - the preset id the session runs, or undefined when unknown.
 * @returns true when the session's tools should be narrowed.
 */
export function isolatesPreset(config, preset) {
  return typeof preset === 'string' && preset !== '' && config.presets.includes(preset)
}

/**
 * Whether a scope's definition of a tool is the preset's own rather than the
 * one inherited straight from the global layer.
 *
 * Identity is the whole test. `tools.get(name, agent)` and `tools.get(name)`
 * return the very same definition object when the agent merely inherits a
 * global registration; a preset that registers or overrides the name puts a
 * different object in the agent's view. A name the agent cannot see at all
 * (`scoped === undefined`) is a global tool some *other* restriction already
 * removed — it is not the preset's, so it stays out of the allow list.
 *
 * @param scoped - the definition the agent's own scope resolves.
 * @param global - the definition the global view resolves.
 * @returns true when the preset owns or overrides the name.
 */
export function isPresetOwnedDefinition(scoped, global) {
  if (scoped === undefined || scoped === null) return false
  return scoped !== global
}

/**
 * Build the `allow` array for one agent.
 *
 * The result is a whitelist, not a blacklist: `tools.restrict({ allow })`
 * removes every inherited name the list omits, so a global or MCP tool that
 * connects *after* the session started is masked the moment it appears,
 * without this plugin having to know its name. Names outside
 * `restrictableNames` are never emitted, because `restrict()` throws on a name
 * it cannot restrict — which is what makes an unknown `extraAllow` entry
 * harmless instead of fatal.
 *
 * @param restrictableNames - every name the agent's scope may restrict.
 * @param isPresetOwned - classifies one restrictable name.
 * @param config - a normalized config.
 * @returns the sorted allow list; may be empty.
 */
export function computeAllow(restrictableNames, isPresetOwned, config) {
  const allow = new Set()
  for (const name of restrictableNames) {
    if (isPresetOwned(name)) allow.add(name)
  }
  for (const name of config.extraAllow) {
    if (restrictableNames.has(name)) allow.add(name)
  }
  for (const name of config.extraDeny) allow.delete(name)
  return [...allow].sort()
}
