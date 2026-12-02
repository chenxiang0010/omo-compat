import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  CLOSED_GOAL_STATUSES,
  GOAL_STATE_PATH,
  OPEN_GOAL_STATUSES,
  createGoal,
  emptyGoalFile,
  formatGoalContext,
  goalFilePath,
  goalForSession,
  isDeliveryMode,
  isGoalStatus,
  isOpenGoal,
  listGoals,
  readGoalFile,
  updateGoal,
  writeGoalFile,
} from "../src/goal"

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "omo-goal-"))
}

describe("goal status vocabulary", () => {
  test("blocked and partial stay open so the shortfall keeps being re-injected", () => {
    expect(isOpenGoal("active")).toBe(true)
    expect(isOpenGoal("blocked")).toBe(true)
    expect(isOpenGoal("partial")).toBe(true)
    expect(isOpenGoal("completed")).toBe(false)
    expect(isOpenGoal("cancelled")).toBe(false)
    expect(isOpenGoal(undefined)).toBe(false)
  })

  test("open and closed sets do not overlap", () => {
    for (const status of OPEN_GOAL_STATUSES) {
      expect(CLOSED_GOAL_STATUSES as readonly string[]).not.toContain(status)
    }
  })

  test("validates statuses and delivery modes", () => {
    expect(isGoalStatus("partial")).toBe(true)
    expect(isGoalStatus("done")).toBe(false)
    expect(isDeliveryMode("make-pr")).toBe(true)
    expect(isDeliveryMode("pr")).toBe(false)
  })
})

describe("goal file", () => {
  test("a missing file reads as empty", () => {
    const dir = scratch()
    try {
      const file = readGoalFile(dir)
      expect(file.goals).toEqual({})
      expect(file.version).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a broken file reads as empty instead of throwing", () => {
    const dir = scratch()
    try {
      mkdirSync(join(dir, ".omo"), { recursive: true })
      writeFileSync(goalFilePath(dir), "{ not json")
      expect(readGoalFile(dir).goals).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("round-trips through disk", () => {
    const dir = scratch()
    try {
      const file = emptyGoalFile()
      createGoal(file, "ses_a", { objective: "ship it", plan_path: ".omo/plans/x.md", verification: ["tests pass"] })
      writeGoalFile(dir, file)

      const reread = readGoalFile(dir)
      const goal = goalForSession(reread, "ses_a")
      expect(goal?.objective).toBe("ship it")
      expect(goal?.plan_path).toBe(".omo/plans/x.md")
      expect(goal?.verification).toEqual(["tests pass"])
      expect(goal?.status).toBe("active")

      const raw = JSON.parse(readFileSync(goalFilePath(dir), "utf8"))
      expect(raw.version).toBe(1)
      expect(Object.keys(raw.goals)).toEqual(["ses_a"])
      expect(resolve(dir, GOAL_STATE_PATH)).toBe(goalFilePath(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("drops malformed entries without losing the good ones", () => {
    const dir = scratch()
    try {
      mkdirSync(join(dir, ".omo"), { recursive: true })
      writeFileSync(
        goalFilePath(dir),
        JSON.stringify({
          version: 1,
          goals: {
            ses_good: { goal_id: "goal_1", session_id: "ses_good", objective: "ok", status: "active" },
            ses_bad: { goal_id: "goal_2" },
          },
        }),
      )
      const file = readGoalFile(dir)
      expect(Object.keys(file.goals)).toEqual(["ses_good"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("createGoal", () => {
  test("requires an objective", () => {
    const file = emptyGoalFile()
    expect(createGoal(file, "ses_a", { objective: "  " }).ok).toBe(false)
    expect(createGoal(file, undefined, { objective: "x" }).ok).toBe(false)
  })

  test("rejects an unknown delivery mode", () => {
    const result = createGoal(emptyGoalFile(), "ses_a", { objective: "x", delivery_mode: "pr" })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("delivery_mode")
  })

  test("defaults to direct delivery and active status", () => {
    const result = createGoal(emptyGoalFile(), "ses_a", { objective: "do the thing" }, "2026-01-01T00:00:00.000Z")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.goal.delivery_mode).toBe("direct")
    expect(result.goal.status).toBe("active")
    expect(result.goal.created_at).toBe("2026-01-01T00:00:00.000Z")
    expect(result.goal.updated_at).toBe(result.goal.created_at)
  })

  test("one session holds at most one open goal", () => {
    const file = emptyGoalFile()
    const first = createGoal(file, "ses_a", { objective: "first" })
    expect(first.ok).toBe(true)
    if (!first.ok) return

    const second = createGoal(file, "ses_a", { objective: "second" })
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.existing?.goal_id).toBe(first.goal.goal_id)
    expect(second.error).toContain("already has an open goal")
  })

  test("a closed goal is replaced by the next create", () => {
    const file = emptyGoalFile()
    const first = createGoal(file, "ses_a", { objective: "first" })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    updateGoal(file, "ses_a", { goal_id: first.goal.goal_id, status: "completed" })

    const second = createGoal(file, "ses_a", { objective: "second" })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.goal.goal_id).not.toBe(first.goal.goal_id)
    expect(Object.keys(file.goals)).toEqual(["ses_a"])
  })

  test("a blocked goal still blocks a new one", () => {
    const file = emptyGoalFile()
    const first = createGoal(file, "ses_a", { objective: "first" })
    if (!first.ok) return
    updateGoal(file, "ses_a", { goal_id: first.goal.goal_id, status: "blocked" })
    expect(createGoal(file, "ses_a", { objective: "second" }).ok).toBe(false)
  })

  test("sessions are independent", () => {
    const file = emptyGoalFile()
    expect(createGoal(file, "ses_a", { objective: "a" }).ok).toBe(true)
    expect(createGoal(file, "ses_b", { objective: "b" }).ok).toBe(true)
    expect(Object.keys(file.goals).sort()).toEqual(["ses_a", "ses_b"])
    expect(listGoals(file).length).toBe(2)
  })
})

describe("updateGoal", () => {
  test("requires a known goal and a valid status", () => {
    const file = emptyGoalFile()
    expect(updateGoal(file, "ses_a", { goal_id: "goal_x", status: "completed" }).ok).toBe(false)
    expect(updateGoal(file, "ses_a", { status: "completed" }).ok).toBe(false)

    const created = createGoal(file, "ses_a", { objective: "x" })
    if (!created.ok) return
    expect(updateGoal(file, "ses_a", { goal_id: created.goal.goal_id, status: "nope" }).ok).toBe(false)
  })

  test("stamps updated_at and keeps the objective", () => {
    const file = emptyGoalFile()
    const created = createGoal(file, "ses_a", { objective: "keep me" }, "2026-01-01T00:00:00.000Z")
    if (!created.ok) return

    const result = updateGoal(
      file,
      "ses_a",
      { goal_id: created.goal.goal_id, status: "partial", reason: "two tasks unmet" },
      "2026-01-02T00:00:00.000Z",
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.goal.status).toBe("partial")
    expect(result.goal.reason).toBe("two tasks unmet")
    expect(result.goal.objective).toBe("keep me")
    expect(result.goal.updated_at).toBe("2026-01-02T00:00:00.000Z")
    expect(result.goal.created_at).toBe("2026-01-01T00:00:00.000Z")
  })

  test("a status change without a new reason drops the stale one", () => {
    const file = emptyGoalFile()
    const created = createGoal(file, "ses_a", { objective: "x" }, "2026-01-01T00:00:00.000Z")
    if (!created.ok) return
    const partial = updateGoal(
      file,
      "ses_a",
      { goal_id: created.goal.goal_id, status: "partial", reason: "only 1 of 3 done" },
      "2026-01-02T00:00:00.000Z",
    )
    expect(partial.ok).toBe(true)
    if (!partial.ok) return
    expect(partial.goal.reason).toBe("only 1 of 3 done")

    const completed = updateGoal(
      file,
      "ses_a",
      { goal_id: created.goal.goal_id, status: "completed" },
      "2026-01-03T00:00:00.000Z",
    )
    expect(completed.ok).toBe(true)
    if (!completed.ok) return
    expect(completed.goal.status).toBe("completed")
    expect(completed.goal.reason).toBeUndefined()
    expect("reason" in completed.goal).toBe(false)
  })

  test("refuses to touch another session's goal", () => {
    const file = emptyGoalFile()
    const created = createGoal(file, "ses_a", { objective: "x" })
    if (!created.ok) return
    const result = updateGoal(file, "ses_b", { goal_id: created.goal.goal_id, status: "cancelled" })
    expect(result.ok).toBe(false)
    expect(file.goals["ses_a"]?.status).toBe("active")
  })
})

describe("formatGoalContext", () => {
  const base = {
    goal_id: "goal_1",
    session_id: "ses_a",
    objective: "ship the fix",
    delivery_mode: "direct" as const,
    verification: ["tests pass", "no lint errors"],
    status: "active" as const,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  }

  test("renders objective, delivery and verification", () => {
    const block = formatGoalContext(base, "D:/work")
    expect(block).toBeDefined()
    if (!block) return
    expect(block).toContain("<Goal_Context>")
    expect(block).toContain("Objective: ship the fix")
    expect(block).toContain("Delivery: direct")
    expect(block).toContain("Status: active")
    expect(block).toContain("Done when:")
    expect(block).toContain("- tests pass")
    expect(block).toContain("</Goal_Context>")
  })

  test("closed goals are not injected", () => {
    expect(formatGoalContext({ ...base, status: "completed" }, "D:/work")).toBeUndefined()
    expect(formatGoalContext({ ...base, status: "cancelled" }, "D:/work")).toBeUndefined()
  })

  test("blocked and partial keep being injected with their reason", () => {
    const blocked = formatGoalContext({ ...base, status: "blocked", reason: "F2 never ran" }, "D:/work")
    expect(blocked).toContain("Status: blocked")
    expect(blocked).toContain("Reason: F2 never ran")
    expect(blocked).toContain("not finished")

    const partial = formatGoalContext({ ...base, status: "partial", reason: "3 of 19" }, "D:/work")
    expect(partial).toContain("Status: partial")
    expect(partial).toContain("Reason: 3 of 19")
  })

  test("reads plan progress when the plan exists", () => {
    const dir = scratch()
    try {
      mkdirSync(join(dir, ".omo", "plans"), { recursive: true })
      writeFileSync(join(dir, ".omo", "plans", "demo.md"), "- [x] one\n- [x] two\n- [ ] three\n")
      const block = formatGoalContext({ ...base, plan_path: ".omo/plans/demo.md" }, dir)
      expect(block).toContain("Plan: .omo/plans/demo.md")
      expect(block).toContain("Progress: 2/3 tasks complete")
      expect(block).toContain("Next task: three")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a missing plan only costs the progress lines", () => {
    const dir = scratch()
    try {
      const block = formatGoalContext({ ...base, plan_path: ".omo/plans/gone.md" }, dir)
      expect(block).toContain("Plan: .omo/plans/gone.md")
      expect(block).not.toContain("Progress:")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
