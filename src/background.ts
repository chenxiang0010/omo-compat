
import { normalizeSubagentInput } from "./mapping"
import {
  extractSessionID,
  formatFullSession,
  isSessionActive,
  latestAssistantText,
  sessionStatus,
  waitForIdle,
  type SessionLike,
} from "./sessions"

export const BACKGROUND_TASK_DESCRIPTION =
  "Run an agent task in the background. Returns the child session ID immediately; the child's last reply is delivered " +
  "to you as a <background-result> message when it finishes. Do NOT poll for results."

export const BACKGROUND_OUTPUT_DESCRIPTION =
  "Get output from a background task. V2 delivers the result automatically, so only call this after a " +
  "<background-result> notification or when you need the current transcript. Timeout values are in milliseconds."

export const BACKGROUND_CANCEL_DESCRIPTION =
  "Cancel a running background task, or all child tasks of this session. Use all=true before a final answer."

export const BACKGROUND_TASK_INPUT = {
  type: "object",
  properties: {
    description: { type: "string", description: "Short task description shown in the session title" },
    prompt: { type: "string", description: "Full detailed prompt for the agent" },
    agent: { type: "string", description: "Agent id to use (any registered agent)" },
    category: {
      type: "string",
      description: "Legacy category (quick, deep-low, ultrabrain, ...); resolves to an agent when agent is absent",
    },
    subagent_type: { type: "string", description: "Legacy alias for agent" },
  },
  required: ["description", "prompt"],
  additionalProperties: false,
} as const

export const BACKGROUND_OUTPUT_INPUT = {
  type: "object",
  properties: {
    task_id: { type: "string", description: "Session ID returned by background_task" },
    taskId: { type: "string", description: "Alias for task_id" },
    sessionID: { type: "string", description: "Alias for task_id" },
    block: { type: "boolean", description: "Wait for completion (default: false)" },
    timeout: { type: "number", description: "Max wait time in ms (default: 60000, max: 600000)" },
    full_session: { type: "boolean", description: "Return the full session transcript (default: false)" },
    include_thinking: { type: "boolean", description: "Include reasoning parts (default: false)" },
    message_limit: { type: "number", description: "Max messages to return (capped at 200)" },
    since_message_id: { type: "string", description: "Return messages after this message ID (exclusive)" },
    include_tool_results: { type: "boolean", description: "Include tool calls and results (default: false)" },
    from_end: { type: "boolean", description: "Read messages from the end of the session" },
    thinking_max_chars: { type: "number", description: "Max characters of reasoning to include (default: 2000)" },
  },
  additionalProperties: false,
} as const

export const BACKGROUND_CANCEL_INPUT = {
  type: "object",
  properties: {
    taskId: { type: "string", description: "Task ID to cancel (required if all=false)" },
    task_id: { type: "string", description: "Alias for taskId" },
    sessionID: { type: "string", description: "Alias for taskId" },
    all: { type: "boolean", description: "Cancel all running child tasks (default: false)" },
  },
  additionalProperties: false,
} as const

type AnyRecord = Record<string, unknown>

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function record(value: unknown): AnyRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : undefined
}

function childrenFromList(value: unknown): AnyRecord[] {
  const listed = record(value)
  const data = Array.isArray(listed?.data) ? listed.data : Array.isArray(value) ? value : []
  return data.filter((entry): entry is AnyRecord => Boolean(record(entry)))
}

export interface BackgroundContext {
  session: SessionLike
  create(input?: Record<string, unknown>): Promise<unknown>
}

export async function runBackgroundTask(raw: unknown, parentID: string | undefined, ctx: BackgroundContext): Promise<string> {
  const input = record(raw) ?? {}
  const normalized = normalizeSubagentInput(input).input
  const agent = text(normalized.agent) ?? text(input.agent)
  const prompt = text(input.prompt)
  const description = text(input.description) ?? "background task"

  if (!agent) return "[ERROR] Agent parameter is required. Specify an agent such as \"explore\", \"librarian\", or \"general\"."
  if (!prompt) return "[ERROR] prompt is required."

  try {
    const child = await ctx.create({
      ...(parentID ? { parentID } : {}),
      title: description,
      agent,
    })
    const sessionID = extractSessionID(child)
    if (!sessionID) return "[ERROR] session.create returned no session ID."

    await ctx.session.prompt({ sessionID, text: prompt })

    return (
      "Background task launched successfully.\n\n" +
      "Task ID: " + sessionID + "\n" +
      "Session ID: " + sessionID + "\n" +
      "Description: " + description + "\n" +
      "Agent: " + agent + "\n\n" +
      "Do NOT poll for results. Its last reply arrives as a <background-result> message when it goes idle."
    )
  } catch (error) {
    return "[ERROR] Failed to launch background task: " + (error instanceof Error ? error.message : String(error))
  }
}

function taskNotFound(taskID: string): string {
  if (/^bg[_-]/.test(taskID)) {
    return (
      "Task not found: " + taskID + "\n\n" +
      "This build uses the child session ID as the task ID (it starts with \"ses_\"). " +
      "Use the Task ID printed by background_task."
    )
  }
  return "Task not found: " + taskID
}

export async function runBackgroundOutput(raw: unknown, ctx: BackgroundContext): Promise<string> {
  const input = record(raw) ?? {}
  const taskID = text(input.task_id) ?? text(input.taskId) ?? text(input.sessionID)
  if (!taskID) return "[ERROR] task_id is required."

  let info: unknown
  try {
    info = await ctx.session.get({ sessionID: taskID })
  } catch {
    return taskNotFound(taskID)
  }

  const timeoutMs = Math.min(Math.max(1, Number(input.timeout ?? 60_000)), 600_000)
  let timedOut = false
  if (input.block === true) {
    try {
      const wait = await waitForIdle(ctx.session, taskID, timeoutMs)
      timedOut = wait.timedOut
    } catch {
      // The session may already be idle or gone; show whatever messages exist.
    }
    try {
      info = await ctx.session.get({ sessionID: taskID })
    } catch {
      // keep the previous info
    }
  }

  let messages: unknown
  try {
    messages = await ctx.session.context({ sessionID: taskID })
  } catch (error) {
    return "[ERROR] Failed to read session messages: " + (error instanceof Error ? error.message : String(error))
  }

  const status = sessionStatus(info, Array.isArray(messages) ? messages : [])
  const header = "Session: " + taskID + "\nStatus: " + status

  if (input.full_session === true) {
    const transcript = formatFullSession(messages, {
      includeThinking: input.include_thinking === true,
      includeToolResults: input.include_tool_results === true,
      messageLimit: typeof input.message_limit === "number" ? input.message_limit : undefined,
      sinceMessageId: text(input.since_message_id),
      fromEnd: input.from_end === true,
      thinkingMaxChars: typeof input.thinking_max_chars === "number" ? input.thinking_max_chars : undefined,
    })
    return header + "\n\n" + transcript + (timedOut ? "\n\n> Timed out after " + timeoutMs + "ms; the task is still running." : "")
  }

  const answer = latestAssistantText(messages)
  if (!answer) {
    const note =
      status === "running"
        ? "The task is still running and has not produced an assistant reply yet. Do not poll; wait for <background-result>."
        : status === "cancelled"
          ? "The task was cancelled before producing an assistant reply."
          : status === "failed"
            ? "The task failed before producing an assistant reply."
            : "No assistant output yet. If the task was just launched, wait for the <background-result> notification."
    return (
      header + "\n\n" + note +
      (timedOut ? "\n\n> Timed out after " + timeoutMs + "ms; the task is still running." : "")
    )
  }

  return header + "\n\n" + answer + (timedOut ? "\n\n> Timed out after " + timeoutMs + "ms; the task is still running." : "")
}

export async function runBackgroundCancel(
  raw: unknown,
  parentID: string | undefined,
  ctx: BackgroundContext,
): Promise<string> {
  const input = record(raw) ?? {}

  if (input.all === true) {
    if (!parentID) return "[ERROR] Cannot cancel all tasks without a parent session."
    let listed: unknown
    try {
      listed = await ctx.session.list({ parentID, limit: 100 })
    } catch (error) {
      return "[ERROR] Failed to list child sessions: " + (error instanceof Error ? error.message : String(error))
    }

    const children = childrenFromList(listed)
    const running: AnyRecord[] = []
    for (const child of children) {
      const id = text(child.id)
      if (!id) continue
      let childInfo: unknown = child
      try {
        childInfo = await ctx.session.get({ sessionID: id })
      } catch {
        // fall back to the list entry
      }
      if (isSessionActive(childInfo)) running.push({ ...child, id })
    }

    if (running.length === 0) return "No running background tasks to cancel."

    const rows: string[] = []
    let cancelled = 0
    for (const child of running) {
      const id = child.id as string
      const title = text(child.title) ?? "(untitled)"
      try {
        const result = await ctx.session.interrupt({ sessionID: id })
        const interrupted = record(result)?.interrupted !== false
        if (interrupted) cancelled += 1
        rows.push("| \`" + id + "\` | " + title + " | " + (interrupted ? "cancelled" : "not running") + " |")
      } catch (error) {
        rows.push("| \`" + id + "\` | " + title + " | error: " + (error instanceof Error ? error.message : String(error)) + " |")
      }
    }

    return (
      "Cancelled " + cancelled + " background task(s):\n\n" +
      "| Session ID | Description | Status |\n" +
      "|---|---|---|\n" +
      rows.join("\n")
    )
  }

  const taskID = text(input.taskId) ?? text(input.task_id) ?? text(input.sessionID)
  if (!taskID) return "[ERROR] Provide a taskId, or set all=true to cancel all running tasks."

  let info: unknown
  try {
    info = await ctx.session.get({ sessionID: taskID })
  } catch {
    return "[ERROR] Task not found: " + taskID
  }

  if (!isSessionActive(info)) {
    return "[ERROR] Cannot cancel task: it is not running.\nSession: " + taskID
  }

  try {
    const result = await ctx.session.interrupt({ sessionID: taskID })
    const interrupted = record(result)?.interrupted !== false
    if (!interrupted) return "[ERROR] Failed to cancel task: " + taskID
    return "Task cancelled successfully\n\nTask ID: " + taskID + "\nSession ID: " + taskID
  } catch (error) {
    return "[ERROR] Error cancelling task: " + (error instanceof Error ? error.message : String(error))
  }
}

export function backgroundTaskTool(ctx: BackgroundContext) {
  return {
    name: "background_task",
    description: BACKGROUND_TASK_DESCRIPTION,
    input: BACKGROUND_TASK_INPUT,
    options: { codemode: true },
    execute: async (input: unknown, context: unknown) => {
      const parentID = text((context as AnyRecord | undefined)?.sessionID)
      return { content: await runBackgroundTask(input, parentID, ctx) }
    },
  }
}

export function backgroundOutputTool(ctx: BackgroundContext) {
  return {
    name: "background_output",
    description: BACKGROUND_OUTPUT_DESCRIPTION,
    input: BACKGROUND_OUTPUT_INPUT,
    options: { codemode: true },
    execute: async (input: unknown) => ({ content: await runBackgroundOutput(input, ctx) }),
  }
}

export function backgroundCancelTool(ctx: BackgroundContext) {
  return {
    name: "background_cancel",
    description: BACKGROUND_CANCEL_DESCRIPTION,
    input: BACKGROUND_CANCEL_INPUT,
    options: { codemode: true },
    execute: async (input: unknown, context: unknown) => {
      const parentID = text((context as AnyRecord | undefined)?.sessionID)
      return { content: await runBackgroundCancel(input, parentID, ctx) }
    },
  }
}
