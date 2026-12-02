import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type AnyRecord = Record<string, unknown>

/** A minimal stand-in for the plugin context that records every registration. */
function fakeContext(directory: string) {
  const tools: AnyRecord[] = []
  const commands: AnyRecord[] = []
  const hooks: AnyRecord[] = []
  const prompts: Array<{ sessionID: string; text: string }> = []

  const editor = {
    add(entry: AnyRecord) {
      tools.push(entry)
    },
    get() {
      return undefined
    },
    remove() {},
    update() {},
    default() {},
  }

  const ctx = {
    location: { directory },
    options: { builtin_agents: false, agents: false },
    plugin: { list: async () => [] },
    mcp: { transform: async () => ({ dispose() {} }) },
    agent: { transform: async () => ({ dispose() {} }) },
    skill: { transform: async () => ({ dispose() {} }) },
    command: {
      transform: async (fn: (e: AnyRecord) => void) => {
        fn({
          add(entry: AnyRecord) {
            commands.push(entry)
          },
          get: () => undefined,
        })
        return { dispose() {} }
      },
    },
    tool: {
      transform: async (fn: (e: AnyRecord) => void) => {
        fn(editor)
        return { dispose() {} }
      },
      hook: async () => ({ dispose() {} }),
    },
    session: {
      hook: async (name: string, handler: AnyRecord) => {
        hooks.push({ name, handler })
        return { dispose() {} }
      },
      get: async () => ({ location: { directory } }),
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input)
        return {}
      },
      wait: async () => ({}),
      context: async () => ({}),
      interrupt: async () => ({}),
      create: async () => ({ id: "ses_child" }),
      update: async () => ({}),
      list: async () => ({ data: [] }),
    },
  }

  return { ctx, tools, commands, hooks, prompts }
}

async function loadPlugin(): Promise<AnyRecord> {
  const mod = await import("../src/index")
  return (mod.default ?? mod) as unknown as AnyRecord
}

function toolNamed(tools: AnyRecord[], name: string): AnyRecord | undefined {
  return tools.find((tool) => tool.name === name)
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-goal-plugin-"))
  mkdirSync(join(dir, ".omo"), { recursive: true })
  return dir
}

describe("goal tools are registered", () => {
  test("create_goal, get_goal and update_goal exist", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools } = fakeContext(dir)
      const dispose = await setup(ctx)

      expect(toolNamed(tools, "create_goal")).toBeDefined()
      expect(toolNamed(tools, "get_goal")).toBeDefined()
      expect(toolNamed(tools, "update_goal")).toBeDefined()

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the goal command is registered alongside the ulw commands", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, commands } = fakeContext(dir)
      const dispose = await setup(ctx)

      const names = commands.map((command) => command.name)
      expect(names).toContain("goal-state")
      expect(names).toContain("ulw-plan")
      expect(names).toContain("ulw-execute")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("create_goal through the plugin", () => {
  test("writes .omo/goal.json and returns the goal id", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      expect(create).toBeDefined()
      if (!create) return

      const execute = create.execute as (input: AnyRecord, context: AnyRecord) => Promise<{ content: string }>
      const result = await execute(
        {
          objective: "execute the demo plan",
          plan_path: ".omo/plans/demo.md",
          delivery_mode: "direct",
          verification: ["all boxes closed"],
        },
        { sessionID: "ses_probe" },
      )

      expect(result.content).toContain("Goal registered")
      expect(existsSync(join(dir, ".omo", "goal.json"))).toBe(true)

      const raw = JSON.parse(readFileSync(join(dir, ".omo", "goal.json"), "utf8"))
      const goal = raw.goals["ses_probe"]
      expect(goal.objective).toBe("execute the demo plan")
      expect(goal.plan_path).toBe(".omo/plans/demo.md")
      expect(goal.delivery_mode).toBe("direct")
      expect(goal.verification).toEqual(["all boxes closed"])
      expect(goal.status).toBe("active")
      expect(goal.goal_id.startsWith("goal_")).toBe(true)

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a second open goal is refused and reports the existing one", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      if (!create) return
      const execute = create.execute as (input: AnyRecord, context: AnyRecord) => Promise<{ content: string }>

      const first = await execute({ objective: "first" }, { sessionID: "ses_probe" })
      const second = await execute({ objective: "second" }, { sessionID: "ses_probe" })

      expect(first.content).toContain("Goal registered")
      expect(second.content).toContain("[ERROR]")
      expect(second.content).toContain("already has an open goal")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("get_goal reads back what create_goal wrote", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      const get = toolNamed(tools, "get_goal")
      if (!create || !get) return
      const createExecute = create.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>
      const getExecute = get.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>

      await createExecute({ objective: "read me back", delivery_mode: "ship" }, { sessionID: "ses_probe" })
      const result = await getExecute({}, { sessionID: "ses_probe" })
      const goal = JSON.parse(result.content)
      expect(goal.objective).toBe("read me back")
      expect(goal.delivery_mode).toBe("ship")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("update_goal moves the goal to partial and keeps injecting it", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools, hooks } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      const update = toolNamed(tools, "update_goal")
      if (!create || !update) return
      const createExecute = create.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>
      const updateExecute = update.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>

      const created = await createExecute({ objective: "half done" }, { sessionID: "ses_probe" })
      const goalID = (JSON.parse(created.content.slice(created.content.indexOf("{"))).goal_id as string) ?? ""
      const goal = JSON.parse(readFileSync(join(dir, ".omo", "goal.json"), "utf8")).goals["ses_probe"]

      await updateExecute({ goal_id: goal.goal_id, status: "partial", reason: "two tasks unmet" }, { sessionID: "ses_probe" })

      const stored = JSON.parse(readFileSync(join(dir, ".omo", "goal.json"), "utf8")).goals["ses_probe"]
      expect(stored.status).toBe("partial")
      expect(stored.reason).toBe("two tasks unmet")

      // partial still injects
      const contextHook = hooks.find((hook) => hook.name === "context")
      expect(contextHook).toBeDefined()
      const handler = contextHook?.handler as (event: AnyRecord) => Promise<void>
      const event = { sessionID: "ses_probe", system: [] as Array<{ type: string; text: string }> }
      await handler(event)
      const text = event.system.map((part) => part.text).join("\n")
      expect(text).toContain("<Goal_Context>")
      expect(text).toContain("Status: partial")
      expect(text).toContain("Reason: two tasks unmet")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a completed goal stops being injected", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools, hooks } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      const update = toolNamed(tools, "update_goal")
      if (!create || !update) return
      const createExecute = create.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>
      const updateExecute = update.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>

      await createExecute({ objective: "finish it" }, { sessionID: "ses_probe" })
      const goal = JSON.parse(readFileSync(join(dir, ".omo", "goal.json"), "utf8")).goals["ses_probe"]
      await updateExecute({ goal_id: goal.goal_id, status: "completed" }, { sessionID: "ses_probe" })

      const contextHook = hooks.find((hook) => hook.name === "context")
      const handler = contextHook?.handler as (event: AnyRecord) => Promise<void>
      const event = { sessionID: "ses_probe", system: [] as Array<{ type: string; text: string }> }
      await handler(event)
      const text = event.system.map((part) => part.text).join("\n")
      expect(text).not.toContain("<Goal_Context>")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the /goal-state command sets a goal from its argument", async () => {
    const dir = scratch()
    try {
      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, commands, prompts } = fakeContext(dir)
      const dispose = await setup(ctx)

      const command = commands.find((entry) => entry.name === "goal-state")
      expect(command).toBeDefined()
      if (!command) return
      const execute = command.execute as (input: AnyRecord) => Promise<void>

      await execute({ sessionID: "ses_probe", prompt: { text: "ship the plugin" } })
      expect(prompts.length).toBe(1)
      expect(prompts[0]?.text).toContain("Goal registered")

      const stored = JSON.parse(readFileSync(join(dir, ".omo", "goal.json"), "utf8")).goals["ses_probe"]
      expect(stored.objective).toBe("ship the plugin")

      // with no argument it reports the current goal instead of creating one
      await execute({ sessionID: "ses_probe", prompt: { text: "" } })
      expect(prompts[1]?.text).toContain("ship the plugin")

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("goal injection sits before boulder injection", async () => {
    const dir = scratch()
    try {
      mkdirSync(join(dir, ".omo", "plans"), { recursive: true })
      writeFileSync(join(dir, ".omo", "plans", "demo.md"), "- [ ] one\n")
      writeFileSync(
        join(dir, ".omo", "boulder.json"),
        JSON.stringify({ active_plan: ".omo/plans/demo.md", plan_name: "demo.md", status: "active" }),
      )

      const plugin = await loadPlugin()
      const setup = plugin.setup as (ctx: unknown) => Promise<() => Promise<void>>
      const { ctx, tools, hooks } = fakeContext(dir)
      const dispose = await setup(ctx)

      const create = toolNamed(tools, "create_goal")
      if (!create) return
      const execute = create.execute as (i: AnyRecord, c: AnyRecord) => Promise<{ content: string }>
      await execute({ objective: "ordered injection", plan_path: ".omo/plans/demo.md" }, { sessionID: "ses_probe" })

      const handler = hooks.find((hook) => hook.name === "context")?.handler as (event: AnyRecord) => Promise<void>
      const event = { sessionID: "ses_probe", system: [] as Array<{ type: string; text: string }> }
      await handler(event)

      const blocks = event.system.map((part) => part.text)
      const goalIndex = blocks.findIndex((block) => block.includes("<Goal_Context>"))
      const boulderIndex = blocks.findIndex((block) => block.includes("<Boulder_Context>"))
      expect(goalIndex).toBeGreaterThanOrEqual(0)
      expect(boulderIndex).toBeGreaterThanOrEqual(0)
      expect(goalIndex).toBeLessThan(boulderIndex)

      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
