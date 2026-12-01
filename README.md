# omo-compat

One OpenCode V2 plugin that replaces the pieces of `oh-my-openagent` that were lost in V2.
Installing it in `plugins` is the whole setup: the plugin registers the compatibility layer,
the 11 agent prompts, the LSP MCP server, the `ulw-plan` / `ulw-execute` skills and their
slash commands, plus the P2 tools (`look_at`, `background_task`, `background_output`,
`background_cancel`, boulder context and the notepad write guard).

```jsonc
// opencode.jsonc
{
  "plugins": ["D:/code/test/omo-compat"]
}
```

Add the line to the project config for one project, or to
`~/.config/opencode/opencode.jsonc` for every project. Remove any older copies of the
skills, commands, agent definitions or LSP MCP entry: the plugin is now their only source.

## What the plugin registers

### 1. Legacy `subagent` arguments

The native tool schema is strict, so legacy keys were dropped before execution. The plugin
adds them to the schema and normalizes them:

| Legacy | Becomes |
| --- | --- |
| `subagent_type` | `agent` |
| `category` (`quick`, `deep-low`, `ultrabrain`, ...) | the agent that does that work |
| `task_id` | `sessionID` |
| `load_skills: [...]` | a "load these skills first" preamble on the prompt |
| `run_in_background` | dropped (V2 children always run in the background) |

### 2. `call_omo_agent`

The old tool name: starts a child session for a named agent (`agent` / `subagent_type` /
`category`), sends the prompt, or continues an existing child with `task_id`. The child's
last reply comes back as a `<background-result>` message.

### 3. LSP MCP server

`vendor/lsp/` holds the TypeScript source of `oh-my-openagent`'s `packages/lsp-tools-mcp`
plus its two workspace dependencies (`@oh-my-opencode/lsp-core` and
`@oh-my-opencode/mcp-stdio-core`), laid out as a `node_modules` tree so the upstream bare
imports resolve without a build step. The plugin registers it as the local MCP server `lsp`,
started with `bun <entry> mcp`, which exposes:

`lsp_diagnostics`, `lsp_goto_definition`, `lsp_find_references`, `lsp_symbols`,
`lsp_prepare_rename`, `lsp_rename`, `lsp_status`, `lsp_format`, `lsp_install_decision`.

It is started with `bun`, so Bun must be on `PATH`. A config entry with the same name wins;
the plugin only sets `lsp` when the config does not already define it.

### 4. `ulw-plan` and `ulw-execute`

`vendor/skills/` holds both skills with their `references/` and `scripts/` folders, so
relative paths in the skill text keep working. The plugin adds them to the skill registry
and registers the matching slash commands `/ulw-plan` and `/ulw-execute`; each command
sends "load this skill, then follow it" plus the arguments into the current session.

### 5. The oh-my-openagent agents

`vendor/agents/` holds the 11 prompt files and `manifest.json` carries what the project config
used to carry (description, mode, color, permissions). The plugin registers them with
`ctx.agent.transform`:

| Agent | Mode |
| --- | --- |
| `sisyphus`, `atlas`, `hephaestus`, `prometheus` | primary |
| `explore`, `librarian`, `metis`, `momus`, `multimodal-looker`, `oracle`, `sisyphus-junior` | subagent |

A same-id agent from the project config is replaced, including the built-in `explore`. Three
options control registration:

```jsonc
"plugins": [{
  "package": "D:/code/test/omo-compat",
  "options": {
    "agents": false,                 // turn off all 11 bundled agents
    "disabled_agents": ["momus"],    // turn off only these bundled agents
    "builtin_agents": false,         // remove OpenCode's build and plan
  }
}]
```

`disabled_agents` is case-insensitive, and `agents: false` still turns off everything. A disabled
bundled agent is not registered at all, so an OpenCode agent with the same id (for example
`explore`) keeps its original definition.

`builtin_agents: false` removes OpenCode's `build` and `plan` agents with `editor.remove`.
`general` and `explore` stay because the bundled prompts delegate to them; disabling those would
break delegation.

After registration the plugin calls `editor.default("sisyphus")`, so new sessions start on
`sisyphus`. An explicit `default_agent` in the project config still wins.

### 6. P2 compatibility tools

Registered with `ctx.tool.transform`:

| Tool | What it does |
| --- | --- |
| `look_at` | Starts a `multimodal-looker` session, attaches local files as `file:` URLs and base64 images as `data:` URLs, waits up to 120s, returns the answer, then archives the session. |
| `background_task` | Starts a child session with `parentID` and returns its session ID immediately. The child's last reply arrives as `<background-result>`. |
| `background_output` | Reads the child transcript. `block: true` waits for idle (default 60s, max 600s); `full_session: true` returns the transcript with message/tool/thinking filters. |
| `background_cancel` | Calls `session.interrupt`. `all: true` cancels every running child of the calling session. |

`look_at` keeps the old input names: `file_path` (or `path`), `file_paths`, `image_data`,
`image_data_list` and `goal`. JSON and text files are embedded in the prompt instead of being
sent as attachments.

The background tools keep their legacy selectors too: `background_task` accepts `category` and
`subagent_type` when `agent` is absent, and `background_output` / `background_cancel` accept
`taskId` and `sessionID` as aliases for `task_id`.

Boulder state:

On every `ctx.session.hook("context")` the plugin reads `.omo/boulder.json` from the project
directory. While the state is active or paused it injects a short `<Boulder_Context>` system block
with the plan path, checkbox progress, next task, elapsed time, worktree and notepad path.
Completed and abandoned states are skipped. The plugin only reads the file; `/ulw-execute`
writes it.

Notepad guard: the `execute.before` hook refuses the `write` tool for
`.omo/notepads/...` and `.sisyphus/notepads/...`. Append with `edit` or a shell `>>`
instead.

## Layout

```
src/mapping.ts        pure argument mapping (no OpenCode imports)
src/assets.ts         locates vendor/, reads the skill files
src/agents.ts         reads the agent manifest and prompt files
src/sessions.ts       session message normalization, status and wait helpers
src/look-at.ts        look_at tool: attachments, prompt, child session
src/background.ts     background_task, background_output, background_cancel
src/boulder.ts        boulder state, plan progress, notepad guard
src/index.ts          the plugin
test/mapping.test.ts    argument mapping tests
test/assets.test.ts     bundled asset tests
test/p2.test.ts         look_at, session and boulder tests
test/background.test.ts background tool tests
vendor/agents/        11 agent prompts + manifest.json
vendor/lsp/           LSP MCP server source (lsp-tools-mcp + lsp-core + mcp-stdio-core)
vendor/skills/        ulw-plan and ulw-execute
```

## Refresh the vendored assets

```sh
# LSP MCP server source (from the oh-my-openagent checkout)
# copy packages/lsp-tools-mcp/src -> vendor/lsp/lsp-tools-mcp/src
# copy each package.json (keep its exports field)
# copy packages/lsp-core/src and packages/mcp-stdio-core/src into
#   vendor/lsp/node_modules/@oh-my-opencode/{lsp-core,mcp-stdio-core}/src
# drop *.test.ts, fixtures/ and *test-support* files

# skills
cp -r packages/shared-skills/skills/ulw-plan    <this package>/vendor/skills/
cp -r packages/shared-skills/skills/ulw-execute <this package>/vendor/skills/

# agent prompts (metadata lives in vendor/agents/manifest.json)
cp <project>/agents/*.md <this package>/vendor/agents/
```

## Test

```sh
bun test
bun run typecheck
```

## Limits

- Categories are not real V2 concepts: they only pick an agent. There is no per-call model choice.
- `load_skills` only adds an instruction; the child must still call the `skill` tool itself.
- `look_at` waits synchronously; a multimodal child that runs past 120s is interrupted.
- `background_output` takes the session ID printed by `background_task` (it starts with `ses_`);
  there is no separate `bg_...` task ID.
- Boulder injection is read-only and per-request. The plugin does not resume or continue sessions
  by itself; the active plan is what tells the agent where to continue.
- The vendored LSP server needs `bun` on `PATH`; without it the `lsp` server fails to start.
- Agent registration overrides agents with the same id, including the built-in `explore`. Set
  `options.agents: false` (all) or `options.disabled_agents: [...]` (some) if a project wants its
  own definitions.
