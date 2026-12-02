import { Plugin } from "@opencode/plugin"
import type { Skill } from "@opencode/plugin"
import { dirname, resolve } from "node:path"
import { DISABLEABLE_BUILTINS, disabledAgentIDs, disablesBuiltinAgents, readAgents, selectAgents } from "./agents"
import { LSP_ENTRY, findPackageRoot, readSkills } from "./assets"
import { backgroundCancelTool, backgroundOutputTool, backgroundTaskTool } from "./background"
import { formatBoulderContext, isNotepadPath, notepadWriteError, readBoulderState } from "./boulder"
import {
  createGoal,
  formatGoalContext,
  goalForSession,
  listGoals,
  readGoalFile,
  updateGoal,
  writeGoalFile,
  type GoalFile,
} from "./goal"
import { lookAtTool } from "./look-at"
import type { PromptFile, SessionLike } from "./sessions"
import { normalizeSubagentInput } from "./mapping"

const TOOL_NAME = "call_omo_agent"
const GOAL_TOOLS = { create: "create_goal", get: "get_goal", update: "update_goal" } as const

const LEGACY_INPUT_PROPERTIES = {
  subagent_type: { type: "string", description: "Legacy alias for agent" },
  category: {
    type: "string",
    description: "Legacy category: quick, unspecified-low, unspecified-high, deep-low, deep-high, ultrabrain, visual-engineering, artistry, writing",
  },
  load_skills: {
    type: "array",
    items: { type: "string" },
    description: "Legacy skill list; every entry is prepended to the prompt as an instruction",
  },
  run_in_background: { type: "boolean", description: "Legacy flag; children always run in the background" },
  task_id: { type: "string", description: "Legacy alias for sessionID" },
} as const

const COMMANDS = [
  {
    name: "ulw-plan",
    description: "Run the ulw-plan workflow: explore first, then write one decision-complete plan before coding.",
    skill: "ulw-plan",
  },
  {
    name: "ulw-execute",
    description: "Run the ulw-execute workflow: execute a written .omo/plans plan with Boulder state and parallel workers.",
    skill: "ulw-execute",
  },
] as const

// OpenCode V2 already ships a native /goal command ("keep working until an objective is met
// [pause|resume|clear]"), a drive loop with its own session storage. A plugin command with the
// same name loses the registration silently, so this one is named goal-state: same state file,
// different job.
const GOAL_COMMAND = {
  name: "goal-state",
  description: "Show this session's registered goal, or set one: /goal-state <objective>",
} as const

type AnyRecord = Record<string, unknown>

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function unwrapID(value: unknown): string | undefined {
  const record = value as AnyRecord | null
  if (!record || typeof record !== "object") return undefined
  if (typeof record.id === "string") return record.id
  const data = record.data as AnyRecord | undefined
  if (data && typeof data.id === "string") return data.id
  return undefined
}

/** Candidate package roots derived from the plugin list, for bundled or relinked installs. */
async function listedRoots(ctx: { plugin: { list: () => Promise<unknown> } }): Promise<string[]> {
  try {
    const listed = (await ctx.plugin.list()) as AnyRecord
    const data = (listed?.data ?? listed) as AnyRecord[]
    if (!Array.isArray(data)) return []
    return data
      .filter((entry) => entry?.id === "omo-compat" && (entry?.source as AnyRecord | undefined)?.type === "local")
      .map((entry) => (entry.source as AnyRecord).path)
      .filter((path): path is string => typeof path === "string")
      .flatMap((path) => (path.endsWith(".ts") || path.endsWith(".js") ? [dirname(path), resolve(dirname(path), "..")] : [path]))
  } catch {
    return []
  }
}

function commandPrompt(skill: string, argumentsText: string): string {
  const args = argumentsText.trim()
  const head = `Load the \`${skill}\` skill with the skill tool and follow it exactly.`
  return args ? `${head}\n\nUser arguments: ${args}` : head
}

export default Plugin.define({
  id: "omo-compat",
  async setup(ctx) {
    const cleanups: Array<() => Promise<void> | void> = []
    const register = (registration: { dispose: () => Promise<void> | void }) => {
      cleanups.push(() => registration.dispose())
      return registration
    }

    // 0) Bundle assets: the agent prompts, the LSP MCP server, the ulw skills and their slash commands.
    //    Installing this one plugin is enough for all of them.
    const root = findPackageRoot(import.meta.url, await listedRoots(ctx))
    if (root) {
      const skills = readSkills(root)

      register(
        await ctx.mcp.transform((editor) => {
          if (editor.get("lsp")) return
          editor.set("lsp", {
            type: "local",
            command: ["bun", resolve(root, LSP_ENTRY), "mcp"],
            disabled: false,
          })
        }),
      )

      const bundled = ctx.options.agents === false ? [] : selectAgents(readAgents(root), disabledAgentIDs(ctx.options.disabled_agents))
      const removedBuiltins = disablesBuiltinAgents(ctx.options.builtin_agents) ? [...DISABLEABLE_BUILTINS] : []

      if (bundled.length > 0 || removedBuiltins.length > 0) {
        register(
          await ctx.agent.transform((editor) => {
            for (const id of removedBuiltins) editor.remove(id)
            for (const agent of bundled) {
              editor.update(agent.id, (current) => {
                current.description = agent.description
                current.mode = agent.mode
                current.system = agent.system
                if (agent.color) current.color = agent.color
                if (agent.permissions) current.permissions = agent.permissions.map((permission) => ({ ...permission }))
              })
            }
            if (bundled.some((agent) => agent.id === "sisyphus")) editor.default("sisyphus")
          }),
        )
      }

      register(
        await ctx.skill.transform((editor) => {
          for (const skill of skills) {
            if (editor.get(skill.id)) {
              editor.update(skill.id, (current) => {
                current.name = skill.name as typeof current.name
                current.description = skill.description
                current.path = skill.path as typeof current.path
                current.content = skill.content
              })
            } else {
              editor.add({
                id: skill.id as Skill.Info["id"],
                name: skill.name as Skill.Info["name"],
                description: skill.description,
                path: skill.path as Skill.Info["path"],
                content: skill.content,
              })
            }
          }
        }),
      )
    }

    // P2: look_at, background task tools, boulder context, notepad write guard.
    const p2Session = {
      wait: (input: { sessionID: string }) => ctx.session.wait(input),
      prompt: (input: { sessionID: string; text: string; files?: PromptFile[] }) => ctx.session.prompt(input),
      context: (input: { sessionID: string }) => ctx.session.context(input),
      interrupt: (input: { sessionID: string }) => ctx.session.interrupt(input),
      get: (input: { sessionID: string }) => ctx.session.get(input),
      create: (input?: Record<string, unknown>) => ctx.session.create(input),
      update: (input: Record<string, unknown>) => ctx.session.update(input as never),
      list: (input?: Record<string, unknown>) => ctx.session.list(input),
    } satisfies SessionLike
    const createChild = (input?: Record<string, unknown>) => ctx.session.create(input)

    register(
      await ctx.tool.transform((editor) => {
        editor.add(lookAtTool({
          session: p2Session,
          create: createChild,
          archive: async (sessionID) => {
            await ctx.session.update({ sessionID, archived: true })
          },
        }))
        editor.add(backgroundTaskTool({ session: p2Session, create: createChild }))
        editor.add(backgroundOutputTool({ session: p2Session, create: createChild }))
        editor.add(backgroundCancelTool({ session: p2Session, create: createChild }))
      }),
    )

    // Resolve the project directory for a session, falling back to the plugin location.
    const sessionDirectory = async (sessionID: string): Promise<string> => {
      try {
        const info = (await ctx.session.get({ sessionID })) as unknown as AnyRecord
        const location = info?.location as AnyRecord | undefined
        if (typeof location?.directory === "string") return location.directory
      } catch {
        // fall through to the plugin location
      }
      return ctx.location.directory
    }

    register(
      await ctx.session.hook("context", async (event) => {
        const directory = await sessionDirectory(event.sessionID)

        // Goal first: it states why the work exists, which frames the plan below it.
        const goals = readGoalFile(directory)
        const goal = goalForSession(goals, event.sessionID)
        if (goal) {
          const block = formatGoalContext(goal, directory)
          if (block) event.system.push({ type: "text", text: block })
        }

        const state = readBoulderState(directory)
        if (!state) return
        const boulder = formatBoulderContext(state, directory)
        if (boulder) event.system.push({ type: "text", text: boulder })
      }),
    )

    register(
      await ctx.tool.hook("execute.before", (event) => {
        if (event.tool !== "write") return
        const input = (event.input ?? {}) as AnyRecord
        const filePath = text(input.filePath) ?? text(input.path) ?? text(input.file_path)
        if (filePath && isNotepadPath(filePath)) throw new Error(notepadWriteError(filePath))
      }),
    )

    // Goal state: one open goal per session, persisted in .omo/goal.json and re-injected on
    // every context build so it survives compaction and session resume. State only - no work runs.
    register(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: GOAL_TOOLS.create,
          description:
            "Register this session's goal: a persistent, single, recoverable statement of what must be delivered. " +
            "State only - it starts no work, edits no plan and runs no command. One session holds at most one open " +
            "goal; close it with update_goal before registering another. Re-injected into context on every turn.",
          input: {
            type: "object",
            properties: {
              objective: {
                type: "string",
                description: "What must be delivered, in detail: the plan, the concrete end state and how completion is judged",
              },
              plan_path: { type: "string", description: "Path to the work plan this goal executes, for example .omo/plans/x.md" },
              delivery_mode: {
                type: "string",
                enum: ["direct", "make-pr", "ship"],
                description: "How the result ships: direct (no commit), make-pr (pull request), ship (merge to done)",
              },
              verification: {
                type: "array",
                items: { type: "string" },
                description: "The checks that must pass before this goal counts as complete",
              },
            },
            required: ["objective"],
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const sessionID = text((context as unknown as AnyRecord).sessionID)
            const directory = await sessionDirectory(sessionID ?? "")
            const file = readGoalFile(directory)
            const result = createGoal(file, sessionID, (input ?? {}) as AnyRecord)
            if (!result.ok) return { content: "[ERROR] " + result.error }
            writeGoalFile(directory, file)
            return {
              content:
                "Goal registered: " +
                result.goal.goal_id +
                " (session " +
                result.goal.session_id +
                ", status active).\n" +
                JSON.stringify(
                  {
                    goal_id: result.goal.goal_id,
                    session_id: result.goal.session_id,
                    status: result.goal.status,
                    created_at: result.goal.created_at,
                  },
                  null,
                  2,
                ),
            }
          },
        })

        editor.add({
          name: GOAL_TOOLS.get,
          description:
            "Read the goal of this session, or every goal in the project when all=true. Returns the goal's objective, " +
            "plan, delivery mode, verification list and lifecycle status.",
          input: {
            type: "object",
            properties: {
              session_id: { type: "string", description: "Session to read; defaults to the calling session" },
              all: { type: "boolean", description: "Return every goal in the project, newest first" },
            },
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const raw = (input ?? {}) as AnyRecord
            const sessionID = text(raw.session_id) ?? text((context as unknown as AnyRecord).sessionID)
            const directory = await sessionDirectory(sessionID ?? "")
            const file = readGoalFile(directory)
            if (raw.all === true) {
              const goals = listGoals(file)
              if (goals.length === 0) return { content: "No goals recorded in " + directory }
              return { content: JSON.stringify(goals, null, 2) }
            }
            const goal = goalForSession(file, sessionID)
            if (!goal) return { content: "No goal registered for session " + (sessionID ?? "(unknown)") }
            return { content: JSON.stringify(goal, null, 2) }
          },
        })

        editor.add({
          name: GOAL_TOOLS.update,
          description:
            "Move a goal through its lifecycle: active, blocked, partial, completed, cancelled. Use blocked or partial " +
            "when work stopped with gaps - those keep being re-injected so the shortfall stays visible.",
          input: {
            type: "object",
            properties: {
              goal_id: { type: "string", description: "Goal to update, as returned by create_goal or get_goal" },
              status: {
                type: "string",
                enum: ["active", "blocked", "partial", "completed", "cancelled"],
                description: "New lifecycle status",
              },
              reason: { type: "string", description: "Why the goal moved, for example the remaining gaps" },
            },
            required: ["goal_id", "status"],
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const sessionID = text((context as unknown as AnyRecord).sessionID)
            const directory = await sessionDirectory(sessionID ?? "")
            const file = readGoalFile(directory)
            const result = updateGoal(file, sessionID, (input ?? {}) as AnyRecord)
            if (!result.ok) return { content: "[ERROR] " + result.error }
            writeGoalFile(directory, file)
            return { content: JSON.stringify(result.goal, null, 2) }
          },
        })
      }),
    )

    register(
      await ctx.command.transform((editor) => {
        editor.add({
          name: GOAL_COMMAND.name,
          description: GOAL_COMMAND.description,
          execute: async ({ sessionID, prompt }) => {
            const argument = ((prompt as { text?: string } | undefined)?.text ?? "").trim()
            const directory = await sessionDirectory(sessionID)
            const file: GoalFile = readGoalFile(directory)
            const current = goalForSession(file, sessionID)

            if (!argument) {
              const block = current ? formatGoalContext(current, directory) : undefined
              await ctx.session.prompt({
                sessionID,
                text: block ?? "No goal is registered for this session. Set one with /goal-state <objective>.",
              })
              return
            }

            const result = createGoal(file, sessionID, { objective: argument })
            if (!result.ok) {
              await ctx.session.prompt({
                sessionID,
                text:
                  "[ERROR] " +
                  result.error +
                  (result.existing ? "\nCurrent goal:\n" + JSON.stringify(result.existing, null, 2) : ""),
              })
              return
            }
            writeGoalFile(directory, file)
            await ctx.session.prompt({
              sessionID,
              text: "Goal registered: " + result.goal.goal_id + "\n\n" + (formatGoalContext(result.goal, directory) ?? ""),
            })
          },
        })
      }),
    )

    register(
      await ctx.command.transform((editor) => {
        for (const command of COMMANDS) {
          editor.add({
            name: command.name,
            description: command.description,
            execute: async ({ sessionID, prompt }) => {
              await ctx.session.prompt({
                sessionID,
                text: commandPrompt(command.skill, (prompt as { text?: string } | undefined)?.text ?? ""),
              })
            },
          })
        }
      }),
    )

    // 1) Declare the legacy argument names on the native subagent tool.
    //    Its schema is strict, so without this the legacy keys are dropped
    //    before any hook sees them.
    register(
      await ctx.tool.transform((editor) => {
        const native = editor.get("subagent")
        if (!native) return

        const input = native.input as AnyRecord
        const properties = (input.properties ?? {}) as AnyRecord
        const merged = { ...properties }
        for (const [key, schema] of Object.entries(LEGACY_INPUT_PROPERTIES)) {
          if (!(key in merged)) merged[key] = schema
        }

        const originalExecute = native.execute
        editor.update("subagent", (tool) => {
          tool.input = { ...input, properties: merged } as typeof tool.input
          tool.execute = (rawInput, toolContext) =>
            originalExecute(normalizeSubagentInput(rawInput).input, toolContext)
        })
      }),
    )

    // 2) Belt and braces: if a legacy key still reaches execution, normalize it there too.
    register(await ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "subagent") return
      const { input, changed } = normalizeSubagentInput(event.input)
      if (changed) event.input = input
    }))

    // 3) call_omo_agent: the tool name old oh-my-openagent prompts call.
    register(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_NAME,
          description:
            "Legacy compatibility tool: start a child session for a named agent and send it a prompt. " +
            "Children always run in the background; when one goes idle its last reply is delivered to you as a " +
            "<background-result> message. Use agent or subagent_type for the agent id, or category for a legacy category.",
          input: {
            type: "object",
            properties: {
              agent: { type: "string", description: "Agent id to run, for example explore or librarian" },
              ...LEGACY_INPUT_PROPERTIES,
              prompt: { type: "string", description: "Full prompt for the child" },
              description: { type: "string", description: "Short label shown in the session title" },
            },
            required: ["prompt"],
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (input, context) => {
            const raw = (input ?? {}) as AnyRecord
            const prompt = text(raw.prompt)
            if (!prompt) return { content: "[ERROR] prompt is required" }

            const normalized = normalizeSubagentInput(raw)
            const agentID = text(normalized.input.agent)
            const continueID = text(normalized.input.sessionID)
            const title = text(raw.description) ?? "call_omo_agent"
            const parentID = text((context as unknown as AnyRecord).sessionID)

            try {
              if (continueID) {
                await ctx.session.prompt({ sessionID: continueID, text: prompt })
                return { content: "Sent prompt to session " + continueID }
              }
              const child = await ctx.session.create({
                ...(parentID ? { parentID } : {}),
                title,
                ...(agentID ? { agent: agentID } : {}),
              })
              const childID = unwrapID(child)
              if (!childID) return { content: "[ERROR] session.create returned no id" }
              await ctx.session.prompt({ sessionID: childID, text: prompt })
              return {
                content:
                  "Started child session " + childID + " (agent: " + (agentID ?? "inherited") + "). " +
                  "It runs in the background; its last reply arrives as a <background-result> message.",
              }
            } catch (error) {
              return { content: "[ERROR] " + (error instanceof Error ? error.message : String(error)) }
            }
          },
        })
      }),
    )

    return async () => {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup()
        } catch {
          // A transform that was already disposed must not block the rest.
        }
      }
    }
  },
})
