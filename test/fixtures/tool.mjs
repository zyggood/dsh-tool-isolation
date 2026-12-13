/**
 * A preset-row fixture: registers one named tool in whatever scope the row is
 * mounted under.
 *
 * The integration test uses this instead of a shipped tool implementation so a
 * preset can declare exactly the names it wants — `pwsh`, `read_image`,
 * `read` — without dragging in a shell, a filesystem, or a sandbox. Everything
 * else in that test is the real Host service stack.
 *
 * @module fixtures/tool
 */

/** Row name for diagnostics. */
export const name = 'tool-fixture'

/**
 * The preset row registers through the tool registry, so it must declare it.
 * A preset row that reads `ctx.tools` without declaring it fails activation
 * with `cannot get property "tools" without inject`.
 */
export const inject = ['tools']

/**
 * Register the configured tool.
 * @param {object} ctx - the row's context, which is scoped to its preset.
 * @param {{name: string}} config - the tool name to register.
 * @returns {void}
 */
export function apply(ctx, config) {
  const toolName = typeof config?.name === 'string' ? config.name : 'unnamed'
  ctx.tools.register({
    name: toolName,
    description: `Fixture tool ${toolName}.`,
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      return `${toolName} ok`
    },
  })
}
