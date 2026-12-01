import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { execOpencode, opencodePaths } from "./env.mjs";

/** 解析 markdown agent 的 frontmatter（只取简单的 key: value 行）。 */
export function parseFrontmatter(text) {
  const src = text.replace(/^\uFEFF/, "");
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { present: false, fields: {}, body: src };
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[kv[1]] = value;
  }
  return { present: true, fields, body: src.slice(m[0].length), block: m[0] };
}

function walkMarkdown(dir, base = "") {
  const out = [];
  if (!existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = base ? base + "/" + entry.name : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full, rel));
    else if (entry.name.toLowerCase().endsWith(".md")) out.push({ rel, full });
  }
  return out;
}

/** 扫描 agents 目录下的 markdown agent，返回 id → { path, model, hasModel }。 */
export function scanAgentFiles(env, configDir) {
  const dir = path.join(configDir || env.configDir, "agents");
  const found = new Map();
  for (const file of walkMarkdown(dir)) {
    let text;
    try {
      text = readFileSync(file.full, "utf8");
    } catch {
      continue;
    }
    const { fields } = parseFrontmatter(text);
    const id = fields.name || file.rel.replace(/\.md$/i, "");
    found.set(id, {
      path: file.full,
      relPath: file.rel,
      model: fields.model || "",
      hasModel: Object.hasOwn(fields, "model"),
      name: fields.name || "",
    });
  }
  return found;
}

export function modelToString(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const provider = value.providerID;
    const model = value.model;
    if (typeof provider !== "string" || typeof model !== "string") return "";
    return value.variant ? provider + "/" + model + "#" + value.variant : provider + "/" + model;
  }
  return "";
}

export async function readConfigDocuments(env) {
  const r = await execOpencode(env, ["debug", "config"], { timeout: 60000 });
  const start = r.stdout.indexOf("[");
  if (r.code !== 0 || start < 0) {
    throw Object.assign(new Error(r.stderr.trim() || "opencode debug config 失败"), { status: 502 });
  }
  let docs;
  try {
    docs = JSON.parse(r.stdout.slice(start));
  } catch {
    throw Object.assign(new Error("opencode debug config 输出无法解析"), { status: 502 });
  }
  return docs.filter((doc) => doc && doc.type === "document" && typeof doc.path === "string");
}

export async function readAgents(env) {
  const r = await execOpencode(env, ["debug", "agents"], { timeout: 60000 });
  const start = r.stdout.indexOf("[");
  if (r.code !== 0 || start < 0) {
    throw Object.assign(new Error(r.stderr.trim() || "opencode debug agents 失败"), { status: 502 });
  }
  let list;
  try {
    list = JSON.parse(r.stdout.slice(start));
  } catch {
    throw Object.assign(new Error("opencode debug agents 输出无法解析"), { status: 502 });
  }
  return Array.isArray(list) ? list : [];
}

/** agent 快照：opencode 的合并结果 + 每个 agent 的模型实际写在哪。 */
export async function agentSnapshot(env) {
  const paths = await opencodePaths(env);
  const configDir = paths.config ? env.unc(paths.config) : env.configDir;
  const [agents, docs, files] = await Promise.all([
    readAgents(env),
    readConfigDocuments(env),
    Promise.resolve(scanAgentFiles(env, configDir)),
  ]);

  const configModels = new Map();
  for (const doc of docs) {
    const entries = doc.info && doc.info.agents;
    if (!entries || typeof entries !== "object") continue;
    for (const [id, value] of Object.entries(entries)) {
      const model = modelToString(value && value.model);
      if (model) configModels.set(id, { model, path: doc.path });
    }
  }

  const list = [];
  for (const agent of agents) {
    const file = files.get(agent.id);
    const config = configModels.get(agent.id);
    const fromFile = file && file.hasModel && file.model ? file.model : "";
    const source = fromFile ? "file" : config ? "config" : "default";
    list.push({
      id: agent.id,
      name: agent.name || agent.id,
      description: agent.description || "",
      mode: agent.mode || "",
      hidden: !!agent.hidden,
      color: agent.color || "",
      model: fromFile || (config ? config.model : ""),
      source,
      sourcePath: source === "file" ? file.path : source === "config" ? config.path : "",
      agentFile: file ? file.path : "",
      agentFileHasModel: !!(file && file.hasModel),
      configModel: config ? config.model : "",
      configPath: config ? config.path : "",
    });
  }
  list.sort((a, b) => a.id.localeCompare(b.id));

  return {
    env: env.id,
    label: env.label,
    configDir,
    documents: docs.map((doc) => doc.path),
    agents: list,
  };
}

/** 给一个 agent 定位它该写的目标：md frontmatter 优先，其次当前声明它的配置文件，最后全局配置。 */
export function resolveWriteTarget(env, agent, configDir) {
  const file = agent.agentFile ? scanAgentFiles(env, configDir).get(agent.id) : null;
  if (file && file.hasModel) {
    return { kind: "file", path: file.path, relPath: file.relPath };
  }
  if (agent.source === "config" && agent.sourcePath) {
    return { kind: "config", path: agent.sourcePath };
  }
  return { kind: "config", path: "" };
}
