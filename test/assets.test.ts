import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DISABLEABLE_BUILTINS, disabledAgentIDs, disablesBuiltinAgents, readAgents, selectAgents } from "../src/agents"
import { LSP_ENTRY, SKILLS, findPackageRoot, readSkills } from "../src/assets"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

describe("findPackageRoot", () => {
  test("finds the root from src assets", () => {
    expect(findPackageRoot(import.meta.url)).toBe(packageRoot)
  })

  test("uses extra roots when the module lives elsewhere", () => {
    const foreign = "file:///C:/elsewhere/dist/index.js"
    expect(findPackageRoot(foreign, [packageRoot])).toBe(packageRoot)
  })

  test("returns undefined when no vendor directory exists", () => {
    expect(findPackageRoot("file:///C:/elsewhere/index.js")).toBeUndefined()
  })
})

describe("bundled assets", () => {
  test("the LSP source entry is present", () => {
    expect(existsSync(resolve(packageRoot, LSP_ENTRY))).toBe(true)
    expect(existsSync(resolve(packageRoot, "vendor/lsp/node_modules/@oh-my-opencode/lsp-core/src/index.ts"))).toBe(true)
    expect(existsSync(resolve(packageRoot, "vendor/lsp/node_modules/@oh-my-opencode/mcp-stdio-core/src/index.ts"))).toBe(true)
  })

  test("both skills read from disk", () => {
    const skills = readSkills(packageRoot)
    expect(skills.map((skill) => skill.id)).toEqual(SKILLS.map((skill) => skill.id))
    for (const skill of skills) {
      expect(skill.content.startsWith("---")).toBe(true)
      expect(skill.path.startsWith(packageRoot)).toBe(true)
      expect(skill.path.endsWith("SKILL.md")).toBe(true)
    }
  })

  test("skill reference files stay next to SKILL.md", () => {
    expect(existsSync(resolve(packageRoot, "vendor/skills/ulw-plan/references/full-workflow.md"))).toBe(true)
    expect(existsSync(resolve(packageRoot, "vendor/skills/ulw-plan/scripts/scaffold-plan.mjs"))).toBe(true)
  })
})

describe("bundled agents", () => {
  test("all oh-my-openagent agents read from disk", () => {
    const agents = readAgents(packageRoot)
    const ids = agents.map((agent) => agent.id)
    expect(ids).toEqual([
      "atlas",
      "explore",
      "hephaestus",
      "librarian",
      "metis",
      "momus",
      "multimodal-looker",
      "oracle",
      "prometheus",
      "sisyphus-junior",
      "sisyphus",
    ])
    for (const agent of agents) {
      expect(agent.system.length).toBeGreaterThan(100)
      expect(agent.description.length).toBeGreaterThan(10)
    }
  })

  test("disabled_agents trims, lowercases and drops junk", () => {
    expect([...disabledAgentIDs([" Momus ", "ORACLE", 3, ""])]).toEqual(["momus", "oracle"])
    expect(disabledAgentIDs(undefined).size).toBe(0)
  })

  test("selectAgents drops the disabled bundle case-insensitively", () => {
    const agents = readAgents(packageRoot)
    const left = selectAgents(agents, disabledAgentIDs(["SISYPHUS", "momus"]))
    expect(left.map((agent) => agent.id)).not.toContain("sisyphus")
    expect(left.map((agent) => agent.id)).not.toContain("momus")
    expect(left.length).toBe(agents.length - 2)
  })

  test("builtin_agents false removes only build and plan", () => {
    expect(disablesBuiltinAgents(false)).toBe(true)
    expect(disablesBuiltinAgents(true)).toBe(false)
    expect(disablesBuiltinAgents(undefined)).toBe(false)
    expect([...DISABLEABLE_BUILTINS]).toEqual(["build", "plan"])
  })

  test("the manifest keeps the modes and colors from the project config", () => {
    const byID = new Map(readAgents(packageRoot).map((agent) => [agent.id, agent]))
    expect(byID.get("sisyphus")?.mode).toBe("primary")
    expect(byID.get("sisyphus")?.color).toBe("#00CED1")
    expect(byID.get("oracle")?.mode).toBe("subagent")
    expect(byID.get("multimodal-looker")?.permissions?.[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(byID.get("sisyphus-junior")?.permissions).toEqual([{ action: "subagent", resource: "*", effect: "deny" }])
  })
})
