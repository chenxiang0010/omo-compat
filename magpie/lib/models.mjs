import { execOpencode } from "./env.mjs";

const GATEWAY = process.env.MAGPIE_ADDR || "127.0.0.1:3425";

function variantsOf(model) {
  const list = Array.isArray(model.variants) ? model.variants : [];
  return list.map((v) => (typeof v === "string" ? v : v && v.id)).filter((v) => typeof v === "string" && v);
}

/** 从 magpie 网关直接取模型（opencode 服务端没起时的兜底）。 */
async function gatewayModels() {
  try {
    const res = await fetch(`http://${GATEWAY}/v1/models`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const body = await res.json();
    const list = Array.isArray(body) ? body : body && body.data;
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => {
        const id = typeof item === "string" ? item : item && item.id;
        if (!id) return null;
        const levels = Array.isArray(item.reasoning_levels) ? item.reasoning_levels : [];
        return {
          key: `magpie/${id}`,
          providerID: "magpie",
          modelID: id,
          name: (item && item.display_name) || id,
          variants: levels,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 某个环境里可选的全部模型。优先问 opencode 自己（含 provider 展开与 variant），
 * 失败时用 magpie 网关的列表补上，至少保证能给 agent 选 magpie 模型。
 */
export async function listModels(env) {
  let fromOpencode = [];
  let error = "";
  try {
    const r = await execOpencode(env, ["api", "GET", "/api/model"], { timeout: 45000 });
    const start = r.stdout.indexOf("{");
    if (r.code === 0 && start >= 0) {
      const body = JSON.parse(r.stdout.slice(start));
      const list = Array.isArray(body.data) ? body.data : [];
      fromOpencode = list
        .filter((m) => m && m.providerID && m.modelID)
        .map((m) => ({
          key: `${m.providerID}/${m.modelID}`,
          providerID: m.providerID,
          modelID: m.modelID,
          name: m.name || m.modelID,
          variants: variantsOf(m),
        }));
    } else {
      error = (r.stderr || "").trim() || `opencode api 退出码 ${r.code}`;
    }
  } catch (err) {
    error = err && err.message ? err.message : String(err);
  }

  let models = fromOpencode;
  if (!models.length) {
    models = await gatewayModels();
  }

  const seen = new Set();
  const unique = [];
  for (const model of models) {
    if (seen.has(model.key)) continue;
    seen.add(model.key);
    unique.push(model);
  }
  unique.sort((a, b) => a.key.localeCompare(b.key));

  return { models: unique, source: fromOpencode.length ? "opencode" : unique.length ? "gateway" : "none", error };
}
