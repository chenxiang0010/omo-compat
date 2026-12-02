import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { parsePlanProgress } from "./boulder"

/** One file per project holds every session's goal. */
export const GOAL_STATE_PATH = ".omo/goal.json"
export const GOAL_VERSION = 1

/** Statuses that still describe unfinished work and must be re-injected. */
export const OPEN_GOAL_STATUSES = ["active", "blocked", "partial"] as const
/** Statuses that close a goal and stop injection. */
export const CLOSED_GOAL_STATUSES = ["completed", "cancelled"] as const
export const GOAL_STATUSES = [...OPEN_GOAL_STATUSES, ...CLOSED_GOAL_STATUSES] as const

export const DELIVERY_MODES = ["direct", "make-pr", "ship"] as const

export type GoalStatus = (typeof GOAL_STATUSES)[number]
export type DeliveryMode = (typeof DELIVERY_MODES)[number]

export interface GoalState {
  goal_id: string
  session_id: string
  objective: string
  plan_path?: string
  delivery_mode: DeliveryMode
  verification: string[]
  status: GoalStatus
  created_at: string
  updated_at: string
  reason?: string
}

export interface GoalFile {
  version: number
  goals: Record<string, GoalState>
}

type AnyRecord = Record<string, unknown>

function record(value: unknown): AnyRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    const item = text(entry)
    if (item) out.push(item)
  }
  return out
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return typeof value === "string" && (GOAL_STATUSES as readonly string[]).includes(value)
}

export function isDeliveryMode(value: unknown): value is DeliveryMode {
  return typeof value === "string" && (DELIVERY_MODES as readonly string[]).includes(value)
}

export function isOpenGoal(status: GoalStatus | undefined): boolean {
  return status !== undefined && (OPEN_GOAL_STATUSES as readonly string[]).includes(status)
}

export function emptyGoalFile(): GoalFile {
  return { version: GOAL_VERSION, goals: {} }
}

function normalizeGoal(value: unknown): GoalState | undefined {
  const raw = record(value)
  if (!raw) return undefined
  const goalID = text(raw.goal_id)
  const sessionID = text(raw.session_id)
  const objective = text(raw.objective)
  if (!goalID || !sessionID || !objective) return undefined
  const status = isGoalStatus(raw.status) ? raw.status : "active"
  const delivery = isDeliveryMode(raw.delivery_mode) ? raw.delivery_mode : "direct"
  const created = text(raw.created_at) ?? new Date(0).toISOString()
  return {
    goal_id: goalID,
    session_id: sessionID,
    objective,
    ...(text(raw.plan_path) ? { plan_path: text(raw.plan_path) } : {}),
    delivery_mode: delivery,
    verification: strings(raw.verification),
    status,
    created_at: created,
    updated_at: text(raw.updated_at) ?? created,
    ...(text(raw.reason) ? { reason: text(raw.reason) } : {}),
  }
}

export function goalFilePath(directory: string): string {
  return resolve(directory, GOAL_STATE_PATH)
}

/** Reads the goal file. A missing or broken file is an empty file, never an error. */
export function readGoalFile(directory: string): GoalFile {
  const path = goalFilePath(directory)
  if (!existsSync(path)) return emptyGoalFile()
  try {
    const parsed = record(JSON.parse(readFileSync(path, "utf8")))
    if (!parsed) return emptyGoalFile()
    const goals: Record<string, GoalState> = {}
    for (const [key, value] of Object.entries(record(parsed.goals) ?? {})) {
      const goal = normalizeGoal(value)
      if (goal) goals[key] = goal
    }
    return { version: GOAL_VERSION, goals }
  } catch {
    return emptyGoalFile()
  }
}

export function writeGoalFile(directory: string, file: GoalFile): void {
  const path = goalFilePath(directory)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ version: GOAL_VERSION, goals: file.goals }, null, 2) + "\n")
}

/** The goal registered for one session, if any. */
export function goalForSession(file: GoalFile, sessionID: string | undefined): GoalState | undefined {
  if (!sessionID) return undefined
  return file.goals[sessionID]
}

/** Every session's goal, newest first. */
export function listGoals(file: GoalFile): GoalState[] {
  return Object.values(file.goals).sort((a, b) => b.created_at.localeCompare(a.created_at))
}

export interface CreateGoalInput {
  objective?: unknown
  plan_path?: unknown
  delivery_mode?: unknown
  verification?: unknown
}

export type CreateGoalResult =
  | { ok: true; goal: GoalState }
  | { ok: false; error: string; existing?: GoalState }

function newGoalID(): string {
  const random = Math.random().toString(36).slice(2, 10)
  return "goal_" + Date.now().toString(36) + random
}

/**
 * Registers the session's goal. State only: it never starts work, touches the plan or runs a command.
 * One session holds at most one open goal; a closed goal is replaced by the next create.
 */
export function createGoal(
  file: GoalFile,
  sessionID: string | undefined,
  input: CreateGoalInput,
  now: string = new Date().toISOString(),
): CreateGoalResult {
  if (!sessionID) return { ok: false, error: "create_goal needs a session; none was provided" }

  const objective = text(input.objective)
  if (!objective) return { ok: false, error: "objective is required and must be a non-empty string" }

  const deliveryRaw = text(input.delivery_mode) ?? "direct"
  if (!isDeliveryMode(deliveryRaw)) {
    return { ok: false, error: "delivery_mode must be one of: " + DELIVERY_MODES.join(", ") }
  }

  const existing = file.goals[sessionID]
  if (existing && isOpenGoal(existing.status)) {
    return {
      ok: false,
      error:
        "This session already has an open goal (" +
        existing.goal_id +
        ", status " +
        existing.status +
        "). Close it with update_goal before registering another.",
      existing,
    }
  }

  const goal: GoalState = {
    goal_id: newGoalID(),
    session_id: sessionID,
    objective,
    ...(text(input.plan_path) ? { plan_path: text(input.plan_path) } : {}),
    delivery_mode: deliveryRaw,
    verification: strings(input.verification),
    status: "active",
    created_at: now,
    updated_at: now,
  }
  file.goals[sessionID] = goal
  return { ok: true, goal }
}

export interface UpdateGoalInput {
  goal_id?: unknown
  status?: unknown
  reason?: unknown
}

export type UpdateGoalResult =
  | { ok: true; goal: GoalState }
  | { ok: false; error: string; current?: GoalState }

/** Moves a goal through its lifecycle. Setting a closed status also stamps updated_at. */
export function updateGoal(
  file: GoalFile,
  sessionID: string | undefined,
  input: UpdateGoalInput,
  now: string = new Date().toISOString(),
): UpdateGoalResult {
  const goalID = text(input.goal_id)
  const status = text(input.status)
  if (!goalID) return { ok: false, error: "goal_id is required" }
  if (!status || !isGoalStatus(status)) {
    return { ok: false, error: "status must be one of: " + GOAL_STATUSES.join(", ") }
  }

  const owner = Object.entries(file.goals).find(([, goal]) => goal.goal_id === goalID)
  if (!owner) return { ok: false, error: "no goal with id " + goalID }
  const [key, current] = owner
  if (sessionID && key !== sessionID) {
    return { ok: false, error: "goal " + goalID + " belongs to another session", current }
  }

  const reason = text(input.reason)
  // A status change without a new reason drops the stale one: a goal marked
  // completed must not keep explaining why it was only partially done.
  const { reason: _previousReason, ...rest } = current
  const next: GoalState = {
    ...rest,
    status,
    updated_at: now,
    ...(reason ? { reason } : {}),
  }
  file.goals[key] = next
  return { ok: true, goal: next }
}

function displayPath(directory: string, path: string): string {
  const target = isAbsolute(path) ? path : resolve(directory, path)
  const rel = relative(directory, target)
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replace(/\\/g, "/") : path
}

/**
 * The context block for an open goal. Closed goals return undefined so they stop nagging.
 * Plan progress is read from the plan file when it is reachable.
 */
export function formatGoalContext(goal: GoalState, directory: string): string | undefined {
  if (!isOpenGoal(goal.status)) return undefined

  const lines: string[] = ["<Goal_Context>", "## Session goal"]

  if (goal.plan_path) {
    const planPath = displayPath(directory, goal.plan_path)
    lines.push("Plan: " + planPath)
    const absolute = isAbsolute(goal.plan_path) ? goal.plan_path : resolve(directory, goal.plan_path)
    if (existsSync(absolute)) {
      try {
        const progress = parsePlanProgress(readFileSync(absolute, "utf8"))
        if (progress.total > 0) {
          lines.push("Progress: " + progress.completed + "/" + progress.total + " tasks complete")
          if (progress.nextTask) lines.push("Next task: " + progress.nextTask)
        }
      } catch {
        // An unreadable plan only costs the progress line.
      }
    }
  }

  lines.push("Objective: " + goal.objective)
  lines.push("Delivery: " + goal.delivery_mode)
  lines.push("Status: " + goal.status)
  if (goal.status !== "active" && goal.reason) lines.push("Reason: " + goal.reason)

  if (goal.verification.length > 0) {
    lines.push("Done when:")
    for (const item of goal.verification) lines.push("- " + item)
  }

  lines.push("")
  if (goal.status === "active") {
    lines.push("This goal is still open. Keep working toward it; do not drift to unrelated work.")
  } else {
    lines.push(
      "This goal is " +
        goal.status +
        ": it is not finished. Report the gap rather than claiming completion.",
    )
  }
  lines.push("</Goal_Context>")
  return lines.join("\n")
}
