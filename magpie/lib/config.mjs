import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import path from "node:path";
import { modify, applyEdits, parse } from "jsonc-parser";
import { opencodePaths } from "./env.mjs";

function eolOf(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function emptyDocument(eol = "\n") {
  return ["{", '  "$schema": "https://opencode.ai/config.json"', "}", ""].join(eol);
}

/** 该环境的全局配置文件；优先 opencode debug paths 给出的 config 目录。 */
export async function resolveConfigFile(env, nativeConfigDir) {
  const dir = nativeConfigDir || env.configDir;
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return path.join(dir, "opencode.jsonc");
}

export function readText(file) {
  if (!existsSync(file)) return { text: emptyDocument(), exists: false };
  const text = readFileSync(file, "utf8");
  if (text.trim() === "") return { text: emptyDocument(eolOf(text)), exists: true };
  return { text, exists: true };
}

/** 读取 agents.<id>.model 的字符串写法（支持展开形式）。 */
export function readAgentModel(text, agentID) {
  const errors = [];
  const root = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !root || typeof root !== "object") return undefined;
  const entry = root.agents && root.agents[agentID];
  if (!entry || typeof entry !== "object") return undefined;
  const model = entry.model;
  if (typeof model === "string") return model;
  if (model && typeof model === "object") {
    const provider = model.providerID;
    const id = model.model;
    if (typeof provider === "string" && typeof id === "string") {
      return model.variant ? provider + "/" + id + "#" + model.variant : provider + "/" + id;
    }
  }
  return undefined;
}

/**
 * 写 agents.<id>.model，保留注释与缩进。
 * model 为空 → 删掉这个键（agent 回到继承/默认）。
 */
export function setAgentModel(text, agentID, model) {
  const errors = [];
  parse(text, errors, { allowTrailingComma: true });
  const format = { insertSpaces: true, tabSize: 2, eol: eolOf(text) };

  if (errors.length) {
    // 原文件已经坏了，不要在原样基础上改，直接给一份最小的合法配置。
    const fresh = { $schema: "https://opencode.ai/config.json", agents: {} };
    fresh.agents[agentID] = model ? { model } : {};
    return JSON.stringify(fresh, null, 2) + format.eol;
  }

  const value = typeof model === "string" ? model.trim() : "";
  let out = applyEdits(
    text,
    modify(text, ["agents", agentID, "model"], value === "" ? undefined : value, { formattingOptions: format }),
  );

  // 清空 model 后可能留下空的 agents.<id> 或 agents，一起收掉，别在配置里攒空壳。
  const probe = () => {
    const errs = [];
    const root = parse(out, errs, { allowTrailingComma: true });
    if (errs.length || !root || typeof root !== "object") return null;
    return root;
  };
  const entry = probe()?.agents?.[agentID];
  if (entry && typeof entry === "object" && Object.keys(entry).length === 0) {
    out = applyEdits(out, modify(out, ["agents", agentID], undefined, { formattingOptions: format }));
    const agents = probe()?.agents;
    if (agents && typeof agents === "object" && Object.keys(agents).length === 0) {
      out = applyEdits(out, modify(out, ["agents"], undefined, { formattingOptions: format }));
    }
  }
  return out;
}

export function writeText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    try {
      copyFileSync(file, file + ".magpie-bak");
    } catch {}
  }
  writeFileSync(file, text, "utf8");
}
