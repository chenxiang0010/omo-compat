const TOKEN = document.querySelector('meta[name="magpie-agents-token"]')?.content || "";

const params = new URLSearchParams(location.search);
const theme = params.get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
const lang = params.get("lang");
if (lang) document.documentElement.lang = lang;

const state = {
  envs: [],
  env: "",
  agents: [],
  models: [],
  modelsError: "",
  drafts: new Map(),
  showHidden: false,
  filter: "",
  busy: false,
};

function api(path, init = {}) {
  return fetch(path.replace(/^\//, ""), {
    ...init,
    headers: { ...(init.headers || {}), "X-Magpie-Agents-Token": TOKEN },
  }).then(async (res) => {
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { error: text }; }
    if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
    return body;
  });
}

function toast(message, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.toggle("err", isError);
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, isError ? 5200 : 2400);
}

function splitModel(value) {
  const raw = String(value || "").trim();
  if (!raw) return { key: "", variant: "" };
  const hash = raw.lastIndexOf("#");
  if (hash > 0) return { key: raw.slice(0, hash), variant: raw.slice(hash + 1) };
  return { key: raw, variant: "" };
}

function joinModel(key, variant) {
  if (!key) return "";
  return variant ? `${key}#${variant}` : key;
}

function variantsFor(key) {
  const model = state.models.find((m) => m.key === key);
  return model ? model.variants : [];
}

function draftOf(agent) {
  if (!state.drafts.has(agent.id)) state.drafts.set(agent.id, { model: agent.model });
  return state.drafts.get(agent.id);
}

function dirtyAgents() {
  return state.agents.filter((agent) => {
    const draft = state.drafts.get(agent.id);
    return draft && draft.model !== agent.model;
  });
}

function updateFooter() {
  const dirty = dirtyAgents();
  const saveAll = document.getElementById("saveAll");
  saveAll.disabled = state.busy || dirty.length === 0;
  saveAll.textContent = dirty.length ? `保存全部 (${dirty.length})` : "保存全部";

  const visible = state.agents.filter((a) => state.showHidden || !a.hidden).length;
  const fromFile = state.agents.filter((a) => a.agentFileHasModel).length;
  const fromConfig = state.agents.filter((a) => a.configModel && !a.agentFileHasModel).length;
  const inherit = state.agents.filter((a) => !a.agentFileHasModel && !a.configModel).length;
  document.getElementById("summary").textContent =
    `${visible} 个 agent · md 指定 ${fromFile} · 配置指定 ${fromConfig} · 继承全局 ${inherit}`;
}

function optionList(currentKey) {
  const options = [];
  const known = new Set();
  for (const model of state.models) {
    known.add(model.key);
    options.push({ value: model.key, label: model.key === model.name ? model.key : `${model.key}  ·  ${model.name}` });
  }
  if (currentKey && !known.has(currentKey)) {
    options.unshift({ value: currentKey, label: `${currentKey}  ·  不在当前列表` });
  }
  return options;
}

function buildRow(agent) {
  const draft = draftOf(agent);
  const parsed = splitModel(draft.model);
  const isDirty = draft.model !== agent.model;

  const row = document.createElement("div");
  row.className = "row" + (isDirty ? " dirty" : "");
  row.dataset.agent = agent.id;

  // 左：id、mode、描述
  const ident = document.createElement("div");
  ident.className = "ident";
  const idLine = document.createElement("div");
  idLine.className = "id";
  if (agent.color) {
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.background = agent.color;
    idLine.append(dot);
  }
  const idText = document.createElement("span");
  idText.textContent = agent.id;
  idLine.append(idText);
  if (agent.hidden) {
    const hiddenTag = document.createElement("span");
    hiddenTag.className = "src";
    hiddenTag.innerHTML = '<span class="tag">hidden</span>';
    idLine.append(hiddenTag);
  }
  ident.append(idLine);
  const desc = document.createElement("div");
  desc.className = "desc";
  desc.textContent = agent.description || agent.name || "";
  desc.title = agent.description || "";
  ident.append(desc);

  // 中：模型 + 档位
  const picker = document.createElement("div");
  picker.className = "picker";

  const modelSelect = document.createElement("select");
  modelSelect.className = "model";
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "（默认 / 继承）";
  modelSelect.append(blank);
  for (const opt of optionList(parsed.key)) {
    const el = document.createElement("option");
    el.value = opt.value;
    el.textContent = opt.label;
    modelSelect.append(el);
  }
  modelSelect.value = parsed.key;

  const variantSelect = document.createElement("select");
  variantSelect.className = "variant";

  const syncVariants = () => {
    const variants = variantsFor(modelSelect.value);
    variantSelect.innerHTML = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "无档位";
    variantSelect.append(none);
    for (const v of variants) {
      const el = document.createElement("option");
      el.value = v;
      el.textContent = v;
      variantSelect.append(el);
    }
    variantSelect.disabled = variants.length === 0;
  };
  syncVariants();
  variantSelect.value = parsed.variant;

  picker.append(modelSelect, variantSelect);

  // 右：来源
  const src = document.createElement("div");
  src.className = "src";
  if (agent.mode) {
    const modeTag = document.createElement("span");
    modeTag.className = "tag mode";
    modeTag.textContent = agent.mode;
    src.append(modeTag, document.createTextNode(" "));
  }
  const short = (p) => String(p || "").split(/[\\/]/).pop() || "";
  if (agent.agentFileHasModel && agent.agentFile) {
    const tag = document.createElement("span");
    tag.className = "tag file";
    tag.textContent = "md";
    tag.title = agent.agentFile;
    src.append(tag, document.createTextNode(" "));
    const p = document.createElement("div");
    p.className = "file";
    p.textContent = short(agent.agentFile);
    p.title = agent.agentFile;
    src.append(p);
  }
  if (agent.configModel && agent.configPath) {
    const tag = document.createElement("span");
    tag.className = "tag config";
    tag.textContent = "config";
    tag.title = agent.configPath;
    src.append(tag, document.createTextNode(" "));
    const p = document.createElement("div");
    p.className = "file";
    p.textContent = short(agent.configPath);
    p.title = agent.configPath;
    src.append(p);
  }
  if (!agent.agentFileHasModel && !agent.configModel) {
    const tag = document.createElement("span");
    tag.className = "tag default";
    tag.textContent = "继承全局";
    src.append(tag);
  }

  // 操作
  const actions = document.createElement("div");
  actions.className = "actions";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "accent";
  save.textContent = "保存";
  const reset = document.createElement("button");
  reset.type = "button";
  reset.textContent = "撤销";

  const refreshRow = () => {
    const dirty = draft.model !== agent.model;
    row.classList.toggle("dirty", dirty);
    save.disabled = !dirty || state.busy;
    reset.disabled = !dirty || state.busy;
    updateFooter();
  };

  save.addEventListener("click", () => saveAgent(agent));
  reset.addEventListener("click", () => {
    state.drafts.set(agent.id, { model: agent.model });
    render();
  });

  modelSelect.addEventListener("change", () => {
    syncVariants();
    const variants = variantsFor(modelSelect.value);
    variantSelect.value = variants.includes(parsed.variant) ? parsed.variant : "";
    draft.model = joinModel(modelSelect.value, variantSelect.value);
    refreshRow();
  });

  variantSelect.addEventListener("change", () => {
    draft.model = joinModel(modelSelect.value, variantSelect.value);
    refreshRow();
  });

  actions.append(reset, save);
  refreshRow();

  row.append(ident, picker, src, actions);
  return row;
}

function render() {
  const list = document.getElementById("list");
  list.innerHTML = "";
  const needle = state.filter.trim().toLowerCase();
  const rows = state.agents.filter((agent) => {
    if (!state.showHidden && agent.hidden) return false;
    if (!needle) return true;
    return agent.id.toLowerCase().includes(needle) || (agent.description || "").toLowerCase().includes(needle);
  });
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.agents.length ? "没有匹配的 agent。" : "这个环境里没有读到 agent。";
    list.append(empty);
  } else {
    for (const agent of rows) list.append(buildRow(agent));
  }
  updateFooter();
}

async function loadEnvironments() {
  const data = await api("/api/environments");
  state.envs = data.environments || [];
  const select = document.getElementById("envSelect");
  select.innerHTML = "";
  for (const env of state.envs) {
    const option = document.createElement("option");
    option.value = env.id;
    option.textContent = env.available ? env.label : `${env.label}（无配置）`;
    option.disabled = !env.available;
    select.append(option);
  }
  const firstAvailable = state.envs.find((env) => env.available);
  state.env = firstAvailable ? firstAvailable.id : state.envs[0]?.id || "windows";
  select.value = state.env;
  select.addEventListener("change", () => {
    state.env = select.value;
    state.drafts.clear();
    loadAgents();
  });
}

async function loadAgents() {
  const list = document.getElementById("list");
  list.innerHTML = '<div class="empty">正在读取 agent…</div>';
  document.getElementById("status").textContent = "";
  state.drafts.clear();
  try {
    const [snapshot, models] = await Promise.all([
      api(`/api/agents?env=${encodeURIComponent(state.env)}`),
      api(`/api/models?env=${encodeURIComponent(state.env)}`).catch((err) => ({ models: [], error: err.message })),
    ]);
    state.agents = snapshot.agents || [];
    state.models = models.models || [];
    state.modelsError = models.error || "";
    const env = state.envs.find((item) => item.id === state.env);
    document.getElementById("configPath").textContent =
      (env && env.configFile) || snapshot.configDir || (env && env.configDir) || "";
    document.getElementById("configPath").title = [snapshot.configDir, ...(snapshot.documents || [])]
      .filter(Boolean)
      .join("\n");
    const bits = [];
    if (env) {
      if (env.managed) bits.push("magpie 已接管");
      if (env.discoveredBy === "magpie") bits.push("路径来自 magpie");
      if (env.version) bits.push(`opencode ${env.version}`);
      if (env.opencode) bits.push(env.opencode);
    }
    const source =
      models.source === "gateway"
        ? "模型来自 magpie 网关（opencode 未响应）"
        : models.source === "none"
          ? "没有读到模型列表"
          : "";
    document.getElementById("status").textContent = source || bits.join(" · ");
    render();
  } catch (err) {
    list.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = `读取失败：${err.message}`;
    list.append(empty);
  }
}

async function saveAgent(agent) {
  const draft = state.drafts.get(agent.id);
  if (!draft) return;
  state.busy = true;
  updateFooter();
  try {
    const result = await api("/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env: state.env, agent: agent.id, model: draft.model }),
    });
    if (!result.changed) toast("配置没有变化");
    else if ((result.written || []).length > 1) toast(`已写入 ${result.kind === "file" ? "md 文件与配置文件" : "配置文件"}`);
    else toast(`已写入 ${result.target.split(/[\\/]/).pop()}`);
    await loadAgents();
  } catch (err) {
    toast(`保存失败：${err.message}`, true);
  } finally {
    state.busy = false;
    updateFooter();
  }
}

async function saveAll() {
  const dirty = dirtyAgents();
  if (!dirty.length) return;
  state.busy = true;
  updateFooter();
  let ok = 0;
  const failures = [];
  for (const agent of dirty) {
    const draft = state.drafts.get(agent.id);
    try {
      await api("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env: state.env, agent: agent.id, model: draft.model }),
      });
      ok++;
    } catch (err) {
      failures.push(`${agent.id}: ${err.message}`);
    }
  }
  state.busy = false;
  if (failures.length) toast(`${ok} 个已保存，${failures.length} 个失败：${failures.join("；")}`, true);
  else toast(`${ok} 个 agent 已保存`);
  await loadAgents();
}

document.getElementById("refresh").addEventListener("click", loadAgents);
document.getElementById("filter").addEventListener("input", (event) => {
  state.filter = event.target.value;
  render();
});
document.getElementById("showHidden").addEventListener("change", (event) => {
  state.showHidden = event.target.checked;
  render();
});
document.getElementById("saveAll").addEventListener("click", saveAll);
document.getElementById("reloadOpencode").addEventListener("click", async () => {
  try {
    const result = await api("/api/reload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env: state.env }),
    });
    toast(result.ok ? "opencode 已重载配置" : `重载失败：${result.stderr || result.stdout || result.code}`, !result.ok);
    if (result.ok) await loadAgents();
  } catch (err) {
    toast(`重载失败：${err.message}`, true);
  }
});

(async () => {
  try {
    await loadEnvironments();
    await loadAgents();
  } catch (err) {
    document.getElementById("list").innerHTML = `<div class="empty">初始化失败：${err.message}</div>`;
  }
})();
