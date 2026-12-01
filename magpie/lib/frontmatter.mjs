import { readFileSync, writeFileSync, copyFileSync } from "node:fs";

/**
 * 只改 markdown frontmatter 里的 model 行，正文和其他字段原样保留。
 * model 为空 → 删掉这一行。
 */
export function setFrontmatterModel(text, model) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const m = text.match(/^(\uFEFF?---)(\r?\n)([\s\S]*?)(\r?\n---)/);
  if (!m) {
    if (!model) return text;
    return ["---", "model: " + model, "---", "", text.replace(/^\uFEFF/, "")].join(eol);
  }
  const [, open, eolOpen, body, close] = m;
  const lines = body.split(/\r?\n/);
  const next = [];
  let replaced = false;
  for (const line of lines) {
    if (/^\s*model\s*:/.test(line)) {
      if (model) {
        next.push("model: " + model);
        replaced = true;
      }
      continue;
    }
    next.push(line);
  }
  if (model && !replaced) {
    // 插到最后一个非空字段后面
    let insertAt = next.length;
    while (insertAt > 0 && next[insertAt - 1].trim() === "") insertAt--;
    next.splice(insertAt, 0, "model: " + model);
  }
  const rebuilt = next.join(eol);
  return text.slice(0, m.index) + open + eolOpen + rebuilt + close + text.slice(m.index + m[0].length);
}

export function writeAgentFile(file, text) {
  try {
    copyFileSync(file, file + ".magpie-bak");
  } catch {}
  writeFileSync(file, text, "utf8");
}

export function readAgentFile(file) {
  return readFileSync(file, "utf8");
}
