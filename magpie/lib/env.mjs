import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";

/**
 * 运行环境抽象：Windows 本机，以及每个装了 opencode 的 WSL 发行版。
 * 两边都能跑 opencode CLI，区别只在 spawn 的命令行与路径写法。
 *
 * 环境发现分两层：
 *   1. 先读 magpie 自己的配置（~/.config/magpie），它已经探测过这台机器上的
 *      opencode，还记下了 magpie 实际接管了哪几套。读一次不到 1ms。
 *   2. 读不到或读出来的文件不存在时，退回 wsl.exe / where.exe 现场探测。
 *      magpie 的配置文件格式不是公开 API，升级可能变，所以只当加速缓存用，
 *      每条线索都要 statSync 验过才算数。
 */

const IS_WIN = process.platform === "win32";

function decode(bytes) {
  // wsl.exe 在 Windows 上输出 UTF-16LE（带 \0 字节），其他情况按 UTF-8 读。
  const looksUtf16 = bytes.length > 1 && bytes.filter((b) => b === 0).length > bytes.length / 4;
  return new TextDecoder(looksUtf16 ? "utf-16le" : "utf-8").decode(bytes);
}

export async function run(argv, options = {}) {
  const proc = Bun.spawn(argv, {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
    env: { ...process.env, ...(options.env || {}) },
  });
  const timer = options.timeout
    ? setTimeout(() => {
        try {
          proc.kill();
        } catch {}
      }, options.timeout)
    : null;
  const [outBytes, errBytes] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
  ]);
  const code = await proc.exited;
  if (timer) clearTimeout(timer);
  return {
    code,
    stdout: decode(new Uint8Array(outBytes)),
    stderr: decode(new Uint8Array(errBytes)),
  };
}

/** magpie 的配置目录（和它自己算的一样：XDG_CONFIG_HOME 优先）。 */
function magpieConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, "magpie");
  return path.join(os.homedir(), ".config", "magpie");
}

function readJSON(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 从 magpie 的配置里读出它探测到的 opencode 配置位置。读不到就返回空。 */
function readMagpieHints() {
  const dir = magpieConfigDir();
  const hints = { configFiles: [], wsl: {}, managed: [] };

  // stash.json 里 "opencode-discover:<绝对路径>" = "1"，是 magpie 探测过的配置文件。
  // 注意里面可能留着已删除文件的记录，必须 statSync 验过。
  const stash = readJSON(path.join(dir, "stash.json"));
  if (stash && typeof stash === "object") {
    const PREFIX = "opencode-discover:";
    for (const key of Object.keys(stash)) {
      if (!key.startsWith(PREFIX)) continue;
      const file = key.slice(PREFIX.length);
      if (isFile(file)) hints.configFiles.push(file);
    }
  }

  // wsl.json 每个发行版一条：home、root(UNC)、paths.opencode、has["dir:.config/opencode"]。
  const wsl = readJSON(path.join(dir, "wsl.json"));
  if (wsl && typeof wsl === "object") {
    for (const [distro, info] of Object.entries(wsl)) {
      if (!info || typeof info !== "object") continue;
      if (!info.home || !info.root) continue;
      hints.wsl[distro] = {
        home: info.home,
        root: info.root,
        opencode: (info.paths && info.paths.opencode) || "",
        hasConfig: !!(info.has && info.has["dir:.config/opencode"]),
        version: (info.versions && info.versions.opencode) || "",
      };
    }
  }

  // library.json / applied.json 说明 magpie 实际接管了哪些 agent。
  const library = readJSON(path.join(dir, "library.json"));
  const agents = library && library.instructions && library.instructions.agents;
  if (Array.isArray(agents)) {
    hints.managed = agents.filter((id) => typeof id === "string" && id.startsWith("opencode"));
  }

  return hints;
}

async function wslDistros() {
  if (!IS_WIN) return [];
  const r = await run(["wsl.exe", "-l", "-q"], { timeout: 20000 });
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, "").trim())
    .filter(Boolean);
}

async function wslHome(distro) {
  const r = await run(["wsl.exe", "-d", distro, "-e", "sh", "-lc", 'printf %s "$HOME"'], { timeout: 20000 });
  const home = r.stdout.trim();
  return r.code === 0 && home.startsWith("/") ? home : "";
}

function uncRoot(distro, posixPath) {
  const tail = posixPath.replace(/^\/+/, "").replace(/\//g, "\\");
  return `\\\\wsl.localhost\\${distro}\\${tail}`;
}

async function resolveOpencode(env) {
  if (env.kind === "win") {
    const r = await run(["where.exe", "opencode"], { timeout: 15000 });
    const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first || "opencode";
  }
  // UNC 上 existsSync 对符号链接不可靠，改在发行版里用 test -x 逐个探。
  const script = [
    'for p in "$HOME/.bun/bin/opencode" "$HOME/.local/bin/opencode" "$HOME/.opencode/bin/opencode"; do',
    '  if [ -x "$p" ]; then printf "%s" "$p"; exit 0; fi',
    "done",
    'command -v opencode 2>/dev/null || true',
  ].join("\n");
  const r = await run(["wsl.exe", "-d", env.distro, "-e", "sh", "-lc", script], { timeout: 20000 });
  const found = r.stdout.trim().split(/\r?\n/).pop() || "";
  return found.startsWith("/") ? found : "opencode";
}

/** 某个环境下该写哪个配置文件：magpie 记下的优先，其次 opencode.jsonc / opencode.json。 */
function pickConfigFile(configDir, hints, kind) {
  const dir = kind === "win" ? configDir : configDir.replace(/\\+$/, "");
  const wanted = hints.configFiles.filter((file) => {
    const parent = path.dirname(file).toLowerCase();
    return parent === dir.toLowerCase();
  });
  // magpie 只记存在的文件，所以这里不用再验。
  const jsonc = wanted.find((file) => file.toLowerCase().endsWith("opencode.jsonc"));
  if (jsonc) return jsonc;
  const json = wanted.find((file) => file.toLowerCase().endsWith("opencode.json"));
  if (json) return json;
  // 都没有：先按 opencode.jsonc 写（opencode 两个都认，jsonc 能写注释）。
  return path.join(configDir, "opencode.jsonc");
}

const cache = new Map();

/** 列出可用环境（Windows + 每个装了 opencode 配置目录的 WSL 发行版）。 */
export async function listEnvironments() {
  const hints = readMagpieHints();
  const envs = [];

  const winHome = os.homedir();
  const winConfig = path.join(winHome, ".config", "opencode");
  envs.push({
    id: "windows",
    label: "Windows",
    kind: "win",
    home: winHome,
    cwd: winHome,
    configDir: winConfig,
    configHint: pickConfigFile(winConfig, hints, "win"),
    unc: (p) => p,
    available: isDir(winConfig),
    managed: hints.managed.includes("opencode"),
    discoveredBy: hints.configFiles.some((f) => path.dirname(f).toLowerCase() === winConfig.toLowerCase())
      ? "magpie"
      : "probe",
  });

  // 发行版列表：magpie 记过的 + wsl.exe 现场列的，并集。
  // magpie 已经列过就别再跑 wsl -l -q（42ms），只有它一条都没记时才现场问。
  const distroSet = new Set(Object.keys(hints.wsl));
  if (distroSet.size === 0) {
    for (const distro of await wslDistros()) distroSet.add(distro);
  }

  for (const distro of distroSet) {
    const hint = hints.wsl[distro];
    const home = (hint && hint.home) || (await wslHome(distro));
    if (!home) continue;
    const configDir = uncRoot(distro, `${home}/.config/opencode`);
    envs.push({
      id: `wsl:${distro}`,
      label: `WSL · ${distro}`,
      kind: "wsl",
      distro,
      home,
      cwd: home,
      configDir,
      configHint: pickConfigFile(configDir, hints, "wsl"),
      unc: (p) => uncRoot(distro, p),
      available: isDir(configDir),
      managed: hints.managed.includes(`opencode@wsl:${distro}`),
      // magpie 记了版本号就不用再问 opencode --version
      version: (hint && hint.version) || "",
      discoveredBy: hint ? "magpie" : "probe",
    });
  }

  // WSL 的 opencode 路径 magpie 记过就直接用，省掉一次 sh 探测（~120ms）。
  // Windows 侧 where.exe 要 70ms，改成第一次真要执行时再解析（见 ensureOpencode）。
  for (const env of envs) {
    if (!env.available) continue;
    if (env.kind === "wsl") {
      const hinted = hints.wsl[env.distro] && hints.wsl[env.distro].opencode;
      if (hinted) env.opencode = hinted;
    }
  }

  return envs;
}

export async function getEnvironment(id) {
  const all = await listEnvironments();
  const found = all.find((env) => env.id === id) || all.find((env) => env.id === "windows");
  if (!found) throw Object.assign(new Error("没有找到可用的 opencode 环境"), { status: 404 });
  if (!found.available) throw Object.assign(new Error(`${found.label} 上没有 opencode 配置目录`), { status: 404 });
  return found;
}

/** 第一次真要跑 opencode 时才解析它的路径（Windows 上 where.exe 要 70ms）。 */
export async function ensureOpencode(env) {
  if (!env.opencode) env.opencode = await resolveOpencode(env);
  return env.opencode;
}

/** 在该环境里执行 opencode CLI。 */
export async function execOpencode(env, args, options = {}) {
  await ensureOpencode(env);
  const cwd = options.cwd || env.cwd;
  const argv =
    env.kind === "win"
      ? [env.opencode, ...args]
      : ["wsl.exe", "-d", env.distro, "--cd", cwd, "-e", env.opencode, ...args];
  const r = await run(argv, { timeout: options.timeout ?? 60000, env: options.env });
  return { ...r, argv };
}

/** opencode debug paths 里的 config 目录（权威来源，兼容 XDG）。 */
export async function opencodePaths(env) {
  const key = `paths:${env.id}`;
  if (cache.has(key)) return cache.get(key);
  const r = await execOpencode(env, ["debug", "paths"], { timeout: 30000 });
  const paths = {};
  if (r.code === 0) {
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^([a-z]+)\s+(.+?)\s*$/);
      if (m) paths[m[1]] = m[2];
    }
  }
  cache.set(key, paths);
  return paths;
}

/** 让缓存失效（改过 magpie 配置或重装 opencode 之后）。 */
export function clearEnvCache() {
  cache.clear();
}
