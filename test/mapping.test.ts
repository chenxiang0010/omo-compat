import { describe, expect, test } from "bun:test"
import { agentForCategory, normalizeSubagentInput, skillsPreamble } from "../src/mapping"

describe("agentForCategory", () => {
  test("maps quick to the focused executor", () => {
    expect(agentForCategory("quick")).toBe("sisyphus-junior")
    expect(agentForCategory(" unspecified-low ")).toBe("sisyphus-junior")
  })
  test("maps deep lanes to general", () => {
    expect(agentForCategory("deep-low")).toBe("general")
    expect(agentForCategory("ultrabrain")).toBe("general")
  })
  test("unknown category stays unknown", () => {
    expect(agentForCategory("nope")).toBeUndefined()
  })
})

describe("normalizeSubagentInput", () => {
  test("subagent_type becomes agent", () => {
    const result = normalizeSubagentInput({ subagent_type: "explore", prompt: "find x" })
    expect(result.changed).toBe(true)
    expect(result.input).toEqual({ agent: "explore", prompt: "find x" })
  })

  test("category becomes a mapped agent", () => {
    const result = normalizeSubagentInput({ category: "quick", prompt: "typo" })
    expect(result.input.agent).toBe("sisyphus-junior")
    expect("category" in result.input).toBe(false)
  })

  test("explicit agent wins over category", () => {
    const result = normalizeSubagentInput({ agent: "oracle", category: "quick", prompt: "p" })
    expect(result.input.agent).toBe("oracle")
  })

  test("task_id becomes sessionID", () => {
    const result = normalizeSubagentInput({ task_id: "ses_123", prompt: "again" })
    expect(result.input.sessionID).toBe("ses_123")
    expect("task_id" in result.input).toBe(false)
  })

  test("load_skills becomes a prompt preamble", () => {
    const result = normalizeSubagentInput({ load_skills: ["git", "rust"], prompt: "do it" })
    expect(String(result.input.prompt)).toStartWith("Before you start, load these skills with the skill tool: 'git', 'rust'.")
    expect(String(result.input.prompt)).toEndWith("do it")
    expect("load_skills" in result.input).toBe(false)
  })

  test("run_in_background is dropped", () => {
    const result = normalizeSubagentInput({ agent: "explore", run_in_background: true, prompt: "p" })
    expect(result.input).toEqual({ agent: "explore", prompt: "p" })
  })

  test("the full legacy call normalizes in one pass", () => {
    const result = normalizeSubagentInput({
      subagent_type: "librarian",
      run_in_background: true,
      load_skills: [],
      description: "docs",
      prompt: "find docs",
      task_id: "ses_abc",
    })
    expect(result.input).toEqual({
      agent: "librarian",
      description: "docs",
      prompt: "find docs",
      sessionID: "ses_abc",
    })
  })

  test("a V2-shaped call is untouched", () => {
    const call = { agent: "explore", description: "d", prompt: "p" }
    const result = normalizeSubagentInput(call)
    expect(result.changed).toBe(false)
    expect(result.input).toEqual(call)
  })

  test("non-objects are handled", () => {
    expect(normalizeSubagentInput(null).changed).toBe(false)
    expect(normalizeSubagentInput("x").changed).toBe(false)
  })
})

describe("skillsPreamble", () => {
  test("accepts objects with name", () => {
    expect(skillsPreamble([{ name: "git" }])).toContain("'git'")
  })
  test("empty means no preamble", () => {
    expect(skillsPreamble([])).toBe("")
    expect(skillsPreamble(undefined)).toBe("")
  })
})
