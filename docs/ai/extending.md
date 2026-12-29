# Extending FolderForge

Write the failing test first, then run `npm run verify` before calling the work done.

## Add a native tool

Model: `src/tools/memory-tools.ts`.

```ts
defineTool({
  name: 'thing_read',
  description: 'Read one thing from the workspace.',
  group: 'file',
  mutates: false,
  risk: 'LOW',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  handler: async (args, ctx) => {
    const path = ctx.container.policy.path.resolveSafe(String(args.path), ctx.projectRoot);
    return { ok: true, data: { path } };
  },
}),
```

Steps:

1. Add it to an existing factory in `src/tools/`, or create a factory and spread it into
   `buildRegistry` in `src/tools/index.ts`.
2. Set `risk` explicitly. Without it the value comes from `src/policy/risk.ts`, then
   defaults to `MEDIUM`. Set `mutates` truthfully: `readonly` mode depends on it.
3. Add `{ name, mutates, risk }` to `FROZEN_TOOLS` in `src/tools/schema-lock.ts`.
4. Update the exact tool count asserted in
   `tests/unit/wave10-studio-command-pipelines.test.ts`.
5. For a new `group`, add it to the relevant entries of `GROUP_PRESETS` in
   `src/tools/index.ts`, at least `full`. A group in no preset is hidden whenever a
   preset is selected.
6. Optionally add the tool to a routing preset in `src/tools/task-presets.ts`. Under
   `adaptive`, unlisted tools stay reachable through `call_runtime_tool`.
7. Test the handler and its denial paths, then run
   `npx vitest run tests/unit/schema-lock.test.ts`.

`audience: 'admin'` hides a tool from agent clients. Use it for anything that approves,
elevates or changes policy. `classifyCall` lets one dispatcher tool report the real risk
of the chosen operation; it must never report less than the operation does.

Renaming or removing a tool, or changing `risk` or `mutates`, is a breaking change.

## Add an external MCP server

For a third-party server, prefer a plugin over core code. Use `folderforge plugin init`,
`validate`, `test`, `pack` and `sign`; see [the plugin SDK](../plugin-sdk.md).

Built-in adapters are the fixed keys of `AdaptersConfig` in `src/core/types.ts`
(`serena`, `playwright`, `desktopCommander`, plus `godot` settings). Adding one means
extending that type, the defaults in `src/runtime/config.ts`, and any sub-tool risk rules
in `src/adapters/child-mcp/risk-map.ts`.

Set `facade: true` for a server with many tools. It is then exposed as
`<adapter>__list_tools` and `<adapter>__call_tool` instead of one entry per tool.
Flat child tools are registered as `MEDIUM`, so review what they can do before enabling.

## Add or change a preset

- Startup presets (`--tools-preset`) are group lists in `GROUP_PRESETS`,
  `src/tools/index.ts`.
- Runtime routing presets (`workspace_route`) are tool-name lists in
  `src/tools/task-presets.ts`. Each must include `ROUTING_RECOVERY_TOOLS`.
- Some clients cap advertised tools. Check `src/server/mcp-server.ts` and the preset
  tests before widening a group.

## Add a CLI command

1. Put the logic in your module, for example `src/<feature>/cli.ts`, as an execute
   function that returns a result instead of exiting deep inside.
2. Dispatch it on `argv[0]` in `src/main.ts`, before server startup.
3. Add it to `printHelp` in `src/main.ts`, add a test, and document it.

## Add a Mission Control screen

1. Create `packages/mission-control/src/screens/<Name>.tsx`.
2. In `packages/mission-control/src/App.tsx`, import it, add a `Route`, and add a `NAV`
   entry with both `vi` and `en` labels.
3. Call the backend with the `api` helper in `packages/mission-control/src/api.ts`.
4. Add the endpoint in the `handle` function of `src/dashboard/server.ts`, behind the
   existing authentication checks. Test unauthenticated and foreign-origin requests.
5. Route any state change through an existing manager or a governed tool call, so it is
   audited.
6. Keep dashboard assets local. The browser suite rejects external requests, including fonts.
7. Follow the [source quick start](../../README.md#from-source). The standalone
   `npm run build:mission-control` builds the SPA. The root build also copies it to the dashboard.

## Add a source module

Create `src/<name>/`, then add its row to [architecture.md](architecture.md).
`tests/unit/ai-docs.test.ts` fails until you do. Run `npm run architecture:check`.
