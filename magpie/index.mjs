import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getEnvironment, listEnvironments, opencodePaths } from "./lib/env.mjs";
import { agentSnapshot } from "./lib/agents.mjs";
import { listModels } from "./lib/models.mjs";
import { readAgentModel, readText, resolveConfigFile, setAgentModel, writeText } from "./lib/config.mjs";
import { readAgentFile, setFrontmatterModel, writeAgentFile } from "./lib/frontmatter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "ui");
const ICON_FILE = path.join(__dirname, "page", "icon.svg");
const TOKEN_PLACEHOLDER = "__MAGPIE_AGENTS_TOKEN__";
const DEFAULT_PORT = Number(process.env.MAGPIE_AGENTS_PORT) || 3489;

let TOKEN = crypto.randomUUID().replace(/-/g, "");
let server = null;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function hostAllowed(host) {
  if (!host) return true;
  const name = host.replace(/:\d+$/, "").toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

// 插件页在 sandbox="allow-scripts" 的 iframe 里，来源是 opaque（Origin: null），
// 所以只对 Origin: null 放行，并且要求每次启动随机生成的 token。
function corsHeaders(req) {
  if (req.headers.get("origin") === "null") {
    return {
      "Access-Control-Allow-Origin": "null",
      "Access-Control-Allow-Headers": "X-Magpie-Agents-Token, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

async function api(req, url) {
  const method = req.method;

  if (url.pathname === "/api/environments" && method === "GET") {
    const envs = await listEnvironments();
    return json({
      environments: envs.map((env) => ({
        id: env.id,
        label: env.label,
        kind: env.kind,
        home: env.home,
        configDir: env.configDir,
        configFile: env.configHint,
        available: env.available,
        managed: !!env.managed,
        version: env.version || "",
        discoveredBy: env.discoveredBy || "probe",
        opencode: env.opencode || "",
      })),
    });
  }

  if (url.pathname === "/api/agents" && method === "GET") {
    const env = await getEnvironment(url.searchParams.get("env") || "windows");
    const snapshot = await agentSnapshot(env);
    return json(snapshot);
  }

  if (url.pathname === "/api/models" && method === "GET") {
    const env = await getEnvironment(url.searchParams.get("env") || "windows");
    return json(await listModels(env));
  }

  if (url.pathname === "/api/agent" && method === "POST") {
    const body = await req.json();
    const envID = body && body.env;
    const agentID = body && body.agent;
    if (typeof agentID !== "string" || !agentID.trim()) {
      return json({ error: "缺少 agent" }, 400);
    }
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const env = await getEnvironment(envID || "windows");
    const paths = await opencodePaths(env);
    const configDir = paths.config ? env.unc(paths.config) : env.configDir;
    const snapshot = await agentSnapshot(env);
    const agent = snapshot.agents.find((item) => item.id === agentID);
    if (!agent) return json({ error: "这个环境里没有该 agent" }, 404);

    // md 的 frontmatter 优先级高于 jsonc：有 md 就写 md，否则写全局配置的 agents.<id>.model。
    // 如果两处都已经有值，两处一起改，免得清掉一处之后另一处的旧值又冒出来。
    // magpie 记过这个环境真实的配置文件就直接用；否则按目录里的 jsonc/json 现找。
    const configFile = env.configHint || (await resolveConfigFile(env, configDir));
    const targets = [];

    if (agent.agentFile) targets.push({ kind: "file", path: agent.agentFile });
    const configHasEntry = !!readAgentModel(readText(configFile).text, agentID);
    if (!agent.agentFile || configHasEntry) targets.push({ kind: "config", path: configFile });

    const changedPaths = [];
    for (const target of targets) {
      if (target.kind === "file") {
        const text = readAgentFile(target.path);
        const next = setFrontmatterModel(text, model);
        if (next !== text) {
          writeAgentFile(target.path, next);
          changedPaths.push(target.path);
        }
      } else {
        const { text } = readText(target.path);
        const next = setAgentModel(text, agentID, model);
        if (next !== text) {
          writeText(target.path, next);
          changedPaths.push(target.path);
        }
      }
    }

    const primary = targets[0];
    return json({
      ok: true,
      changed: changedPaths.length > 0,
      target: primary.path,
      kind: primary.kind,
      written: changedPaths,
      model,
    });
  }

  if (url.pathname === "/api/reload" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const env = await getEnvironment((body && body.env) || "windows");
    const { execOpencode } = await import("./lib/env.mjs");
    const r = await execOpencode(env, ["reload"], { timeout: 45000 });
    return json({ ok: r.code === 0, code: r.code, stdout: r.stdout.trim(), stderr: r.stderr.trim() });
  }

  return new Response("Not Found", { status: 404 });
}

async function route(req) {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api/")) {
    const cors = corsHeaders(req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.headers.get("x-magpie-agents-token") !== TOKEN) {
      return json({ error: "forbidden" }, 403, cors);
    }
    let res;
    try {
      res = await api(req, url);
    } catch (err) {
      res = json({ error: (err && err.message) || String(err) }, (err && err.status) || 500);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  return staticFile(req, url);
}

function staticFile(req, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const file = path.resolve(UI_DIR, rel);
  const inside = file === UI_DIR || file.startsWith(UI_DIR + path.sep);
  if (inside && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
    if (rel === "index.html") {
      const html = fs.readFileSync(file, "utf8").replaceAll(TOKEN_PLACEHOLDER, TOKEN);
      return new Response(html, { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
    }
    return new Response(fs.readFileSync(file), { headers: { "Content-Type": type } });
  }
  if (url.pathname === "/icon.svg" && fs.existsSync(ICON_FILE)) {
    return new Response(fs.readFileSync(ICON_FILE), { headers: { "Content-Type": "image/svg+xml" } });
  }
  return new Response("Not Found", { status: 404 });
}

export function startServer(options = {}) {
  const port = options.port === undefined ? DEFAULT_PORT : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("无效端口");
  if (server && server.port === port) return server;
  if (server) {
    server.stop(true);
    server = null;
  }
  server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (!hostAllowed(req.headers.get("host"))) return new Response("Forbidden", { status: 403 });
      try {
        return await route(req);
      } catch (err) {
        return json({ error: (err && err.message) || String(err) }, 500);
      }
    },
  });
  return server;
}

if (import.meta.main) {
  const s = startServer();
  console.log("magpie-opencode-agents listening on http://127.0.0.1:" + s.port);
}

export default {
  id: "magpie-opencode-agents",
  server: async (input, options) => {
    startServer(options || {});
    return {};
  },
};
