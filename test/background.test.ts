
import { describe, expect, test } from "bun:test"
import { BACKGROUND_CANCEL_INPUT, BACKGROUND_OUTPUT_INPUT, BACKGROUND_TASK_INPUT, runBackgroundCancel, runBackgroundOutput, runBackgroundTask } from "../src/background"

type AnyRecord = Record<string, unknown>

function fakeSession(overrides: AnyRecord = {}) {
  const calls: string[] = []
  const session = {
    wait: async () => {
      calls.push("wait")
    },
    prompt: async (input: { sessionID: string; text: string }) => {
      calls.push("prompt:" + input.text)
    },
    context: async () => [
      { type: "user", text: "hi" },
      { type: "assistant", content: [{ type: "text", text: "BG_OK" }] },
      { type: "idle" },
    ],
    interrupt: async () => {
      calls.push("interrupt")
      return { interrupted: true }
    },
    get: async () => ({
      time: { busy: "2026-01-01T00:00:02Z", idle: "2026-01-01T00:00:01Z" },
      outcome: "succeeded",
    }),
    create: async () => ({ id: "ses_child" }),
    update: async () => undefined,
    list: async () => ({ data: [] }),
    ...overrides,
  }
  return { session, calls }
}

describe("background tools", () => {
  test("background_task starts a child and returns its session id", async () => {
    const { session, calls } = fakeSession()
    const text = await runBackgroundTask(
      { description: "demo", prompt: "do it", agent: "probe" },
      "ses_parent",
      { session: session as never, create: session.create },
    )
    expect(text).toContain("Session ID: ses_child")
    expect(text).toContain("Agent: probe")
    expect(calls).toContain("prompt:do it")
  })

  test("background_task maps a legacy category to an agent", async () => {
    const { session } = fakeSession()
    const text = await runBackgroundTask(
      { description: "demo", prompt: "do it", category: "quick" },
      "ses_parent",
      { session: session as never, create: session.create },
    )
    expect(text).toContain("Agent: sisyphus-junior")
  })

  test("background_output returns the latest assistant text", async () => {
    const { session } = fakeSession()
    const text = await runBackgroundOutput({ task_id: "ses_child" }, {
      session: session as never,
      create: session.create,
    })
    expect(text).toContain("Status: running")
    expect(text).toContain("BG_OK")
  })

  test("background_output reports a cancelled task", async () => {
    const { session } = fakeSession({
      get: async () => ({ time: { busy: "2026-01-01T00:00:01Z", idle: "2026-01-01T00:00:02Z" }, outcome: "interrupted" }),
      context: async () => [{ type: "user", text: "hi" }, { type: "idle" }],
    })
    const text = await runBackgroundOutput({ task_id: "ses_child" }, {
      session: session as never,
      create: session.create,
    })
    expect(text).toContain("Status: cancelled")
    expect(text).toContain("cancelled before producing")
  })

  test("background_cancel refuses a session that is not running", async () => {
    const { session } = fakeSession({
      get: async () => ({ time: { busy: "2026-01-01T00:00:01Z", idle: "2026-01-01T00:00:02Z" }, outcome: "succeeded" }),
    })
    const text = await runBackgroundCancel({ taskId: "ses_child" }, "ses_parent", {
      session: session as never,
      create: session.create,
    })
    expect(text).toContain("Cannot cancel")
  })

  test("background_cancel all interrupts running children", async () => {
    const { session, calls } = fakeSession({
      list: async () => ({
        data: [{ id: "ses_a", title: "A", time: { busy: "2026-01-01T00:00:02Z", idle: "2026-01-01T00:00:01Z" } }],
      }),
    })
    const text = await runBackgroundCancel({ all: true }, "ses_parent", {
      session: session as never,
      create: session.create,
    })
    expect(text).toContain("Cancelled 1 background task")
    expect(calls).toContain("interrupt")
  })

  test("background_cancel all reports an empty list", async () => {
    const { session } = fakeSession()
    const text = await runBackgroundCancel({ all: true }, "ses_parent", {
      session: session as never,
      create: session.create,
    })
    expect(text).toContain("No running background tasks")
  })
})

describe("legacy tool schemas", () => {
  test("background_task keeps the legacy selectors", () => {
    const properties = BACKGROUND_TASK_INPUT.properties as AnyRecord
    expect(properties.category).toBeDefined()
    expect(properties.subagent_type).toBeDefined()
    expect(BACKGROUND_TASK_INPUT.required as readonly string[]).not.toContain("agent")
  })

  test("background_output keeps the id aliases", () => {
    const properties = BACKGROUND_OUTPUT_INPUT.properties as AnyRecord
    expect(properties.taskId).toBeDefined()
    expect(properties.sessionID).toBeDefined()
  })

  test("background_cancel keeps the sessionID alias", () => {
    const properties = BACKGROUND_CANCEL_INPUT.properties as AnyRecord
    expect(properties.sessionID).toBeDefined()
  })
})
