
import { describe, expect, test } from "bun:test"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  LOOK_AT_INPUT,
  buildLookAtPrompt,
  inferMimeFromBase64,
  inferMimeFromPath,
  normalizeLookAtArgs,
  prepareLookAtInput,
  validateLookAtArgs,
} from "../src/look-at"
import {
  extractSessionID,
  formatFullSession,
  isSessionActive,
  latestAssistantText,
  normalizeMessage,
  waitForIdle,
} from "../src/sessions"
import { formatBoulderContext, isNotepadPath, parsePlanProgress } from "../src/boulder"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

describe("look_at", () => {
  test("normalizes the path alias and singular inputs", () => {
    const args = normalizeLookAtArgs({ path: "/tmp/a.png", goal: "what" })
    expect(args.file_path).toBe("/tmp/a.png")
    expect(args.goal).toBe("what")
  })

  test("requires one input and a goal", () => {
    expect(validateLookAtArgs({ goal: "" })).toContain("at least one")
    expect(validateLookAtArgs({ file_path: "/tmp/a.png", goal: "" })).toContain("goal")
  })

  test("rejects remote urls and mixed singular/plural", () => {
    expect(validateLookAtArgs({ file_path: "https://x/a.png", goal: "g" })).toContain("Remote")
    expect(
      validateLookAtArgs({ file_path: "/a", file_paths: ["/b"], goal: "g" }),
    ).toContain("not both")
  })

  test("infers mime types from paths and base64", () => {
    expect(inferMimeFromPath("a.PNG")).toBe("image/png")
    expect(inferMimeFromPath("a.pdf")).toBe("application/pdf")
    expect(inferMimeFromBase64("iVBORw0KGgoAAA")).toBe("image/png")
    expect(inferMimeFromBase64("data:image/jpeg;base64,/9j/4AAQ")).toBe("image/jpeg")
  })

  test("builds a prompt with attachments and the goal", () => {
    const prompt = buildLookAtPrompt("extract the title", ["a.png"])
    expect(prompt).toContain("Attached: a.png")
    expect(prompt).toContain("Goal: extract the title")
  })

  test("text files become inline content instead of attachments", () => {
    const result = prepareLookAtInput({ file_path: resolve(packageRoot, "README.md"), goal: "summarize" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.files.length).toBe(0)
    expect(result.value.prompt).toContain("Attached text file")
  })

  test("base64 images become data urls", () => {
    const result = prepareLookAtInput({ image_data: "iVBORw0KGgoAAAA", goal: "describe" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.files[0]?.uri.startsWith("data:image/png;base64,")).toBe(true)
  })
})

describe("session messages", () => {
  test("normalizes assistant content into text, reasoning and tools", () => {
    const message = normalizeMessage({
      id: "m1",
      type: "assistant",
      agent: "probe",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "PROBE_OK" },
        { type: "tool", name: "read", state: { status: "completed", input: { filePath: "a" }, content: [{ type: "text", text: "data" }] } },
      ],
    })
    expect(message?.text).toBe("PROBE_OK")
    expect(message?.reasoning).toBe("thinking")
    expect(message?.tools[0]?.name).toBe("read")
    expect(message?.tools[0]?.output).toBe("data")
  })

  test("extracts the latest assistant text", () => {
    const messages = [
      { type: "user", text: "hello" },
      { type: "assistant", content: [{ type: "text", text: "first" }] },
      { type: "assistant", content: [{ type: "text", text: "second" }] },
    ]
    expect(latestAssistantText(messages)).toBe("second")
  })

  test("formats a transcript with limits and filters", () => {
    const messages = [
      { id: "u1", type: "user", text: "hello" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "world" }, { type: "reasoning", text: "why" }] },
    ]
    const transcript = formatFullSession(messages, { includeThinking: true, messageLimit: 1, fromEnd: true })
    expect(transcript).not.toContain("hello")
    expect(transcript).toContain("world")
    expect(transcript).toContain("[reasoning]")
  })

  test("detects active sessions from busy/idle timestamps", () => {
    expect(isSessionActive({ time: { busy: "2026-01-01T00:00:02Z", idle: "2026-01-01T00:00:01Z" } })).toBe(true)
    expect(isSessionActive({ time: { busy: "2026-01-01T00:00:01Z", idle: "2026-01-01T00:00:02Z" } })).toBe(false)
    expect(isSessionActive({})).toBe(false)
    expect(isSessionActive({ time: { created: "2026-01-01T00:00:00Z" } })).toBe(true)
  })

  test("unwraps session IDs from API responses", () => {
    expect(extractSessionID({ id: "ses_1" })).toBe("ses_1")
    expect(extractSessionID({ data: { id: "ses_2" } })).toBe("ses_2")
    expect(extractSessionID("ses_3")).toBe("ses_3")
  })

  test("waitForIdle reports a timeout instead of throwing", async () => {
    const session = { wait: () => new Promise(() => undefined) }
    const result = await waitForIdle(session as never, "ses_x", 5)
    expect(result.timedOut).toBe(true)
  })
})

describe("boulder", () => {
  test("counts plan checkboxes and finds the next task", () => {
    const progress = parsePlanProgress("- [x] done\n- [ ] next task\n  - [ ] nested")
    expect(progress.total).toBe(3)
    expect(progress.completed).toBe(1)
    expect(progress.nextTask).toBe("next task")
  })

  test("formats an active boulder block", () => {
    const block = formatBoulderContext(
      { active_plan: ".omo/plans/demo.md", plan_name: "demo.md", status: "active", started_at: "2026-01-01T00:00:00Z" },
      "D:/work",
      Date.parse("2026-01-01T00:01:05Z"),
    )
    expect(block).toContain("<Boulder_Context>")
    expect(block).toContain("Plan: .omo/plans/demo.md")
    expect(block).toContain("Notepad: .omo/notepads/demo/")
    expect(block).toContain("Elapsed: 1m 5s")
  })

  test("completed boulders are not injected", () => {
    expect(formatBoulderContext({ active_plan: ".omo/plans/demo.md", status: "completed" }, "D:/work")).toBeUndefined()
  })

  test("notepad paths match on both roots", () => {
    expect(isNotepadPath(".omo/notepads/demo/learnings.md")).toBe(true)
    expect(isNotepadPath("D:/work/.sisyphus/notepads/x.md")).toBe(true)
    expect(isNotepadPath("D:/work/src/notepads/x.md")).toBe(false)
  })
})

describe("tool schemas", () => {
  test("look_at keeps the path alias", () => {
    const properties = LOOK_AT_INPUT.properties as Record<string, unknown>
    expect(properties.path).toBeDefined()
  })
})
