/**
 * Pure argument mapping from the oh-my-openagent / V1 agent vocabulary to
 * OpenCode V2's subagent tool. No OpenCode imports: unit-testable on its own.
 */

/** V2 has no categories. Route each one to the agent that does that kind of work. */
export const CATEGORY_AGENTS: Readonly<Record<string, string>> = {
  "visual-engineering": "general",
  artistry: "general",
  ultrabrain: "general",
  "deep-low": "general",
  "deep-high": "general",
  quick: "sisyphus-junior",
  "unspecified-low": "sisyphus-junior",
  "unspecified-high": "general",
  writing: "general",
}

export const LEGACY_ONLY_KEYS = [
  "subagent_type",
  "category",
  "load_skills",
  "run_in_background",
  "task_id",
] as const

export function agentForCategory(category: string): string | undefined {
  return CATEGORY_AGENTS[category.trim().toLowerCase()]
}

export function skillsPreamble(value: unknown): string {
  const skills = Array.isArray(value)
    ? value
        .map((entry) => {
          if (typeof entry === "string") return entry
          if (entry && typeof entry === "object" && "name" in entry) {
            return String((entry as { name?: unknown }).name ?? "")
          }
          return ""
        })
        .map((name) => name.trim())
        .filter(Boolean)
    : []
  if (skills.length === 0) return ""
  return (
    "Before you start, load these skills with the skill tool: " +
    skills.map((name) => "'" + name + "'").join(", ") +
    ".\n\n"
  )
}

export interface NormalizedSubagentInput {
  input: Record<string, unknown>
  changed: boolean
  legacy: boolean
}

/**
 * Rewrite a legacy subagent() call into V2's shape:
 *   subagent_type / category -> agent
 *   task_id                  -> sessionID
 *   load_skills              -> an instruction prepended to the prompt
 *   run_in_background        -> dropped (V2 children always run in the background)
 */
export function normalizeSubagentInput(raw: unknown): NormalizedSubagentInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { input: {}, changed: false, legacy: false }
  }

  const input: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  let changed = false
  let legacy = false

  const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key)
  const drop = (key: string) => {
    if (!has(key)) return
    delete input[key]
    changed = true
  }

  if (has("subagent_type")) {
    legacy = true
    const target = input.subagent_type
    if (!has("agent") && typeof target === "string" && target.trim() !== "") {
      input.agent = target.trim()
    }
    drop("subagent_type")
  }

  if (has("category")) {
    legacy = true
    const category = input.category
    if (!has("agent") && typeof category === "string") {
      const target = agentForCategory(category)
      if (target) input.agent = target
    }
    drop("category")
  }

  if (has("task_id")) {
    legacy = true
    const sessionID = input.task_id
    if (!has("sessionID") && typeof sessionID === "string" && sessionID.trim() !== "") {
      input.sessionID = sessionID.trim()
    }
    drop("task_id")
  }

  if (has("load_skills")) {
    legacy = true
    const preamble = skillsPreamble(input.load_skills)
    if (preamble) {
      const prompt = typeof input.prompt === "string" ? input.prompt : ""
      input.prompt = preamble + prompt
    }
    drop("load_skills")
  }

  if (has("run_in_background")) {
    legacy = true
    drop("run_in_background")
  }

  return { input, changed, legacy }
}
