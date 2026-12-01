# magpie-opencode-agents

magpie 页面插件：列出 OpenCode 里可见的 agent，给每个 agent 设置模型（含推理档位），写回 OpenCode 配置。同时支持 **Windows** 和 **WSL 发行版**两套 OpenCode。

## 为什么需要本地服务

magpie 的页面插件跑在 `sandbox="allow-scripts"` 的 iframe 里，CSP 是 `connect-src 'none'`，页面自己发不出任何请求，也没有读磁盘、跑命令的能力。所以这个插件是「页面 + 本地服务」结构：

- `page/` —— magpie 窗口里的入口页，只负责拿到端口后跳转。
- `ui/` —— 真正的界面，由插件宿主里的 Bun 服务提供。
- `lib/` —— 读 agent、读模型、改配置。

## 数据来源

| 需要什么 | 从哪来 |
| --- | --- |
| agent 列表、hidden、mode、color、描述 | `opencode debug agents` |
| 某个 agent 的 model 写在哪 | `opencode debug config` 的文档列表 + `agents/<id>.md` frontmatter |
| 可选模型与推理档位 | `opencode api GET /api/model`（失败时退回 magpie 网关 `/v1/models`） |
| 配置目录 | `opencode debug paths` 的 `config` 行 |
| 配置文件真实路径 | magpie 的 `stash.json`（见下） |

WSL 里的 opencode 通过 `wsl.exe -d <distro> --cd <home> -e <opencode> …` 调用，配置文件通过 `\\wsl.localhost\<distro>\…` 读写。

## 环境发现：先问 magpie，再自己探

找出「这台机器上有哪几套 OpenCode、各自的配置文件在哪」有两层策略，优先第一层：

**第一层 —— 读 magpie 自己的配置**（约 0.3ms，命中时完全不启动子进程）

| 文件 | 用途 |
| --- | --- |
| `~/.config/magpie/stash.json` | 键名 `opencode-discover:<绝对路径>`，值 `"1"`。这就是 magpie 发现的配置文件绝对路径，Windows 与 WSL 的 UNC 路径都在里面。 |
| `~/.config/magpie/wsl.json` | 每个 WSL 发行版的 `home`、`root`（UNC 根）、`paths.opencode`、`versions.opencode`、`has["dir:.config/opencode"]`。 |
| `~/.config/magpie/library.json` | `instructions.agents` 里形如 `opencode` / `opencode@wsl:<distro>` 的条目，说明 magpie 认下并接管了哪几套。 |

这些格式不是公开 API，所以只当**加速缓存**用：每条线索都要用 `statSync` 验过文件确实存在才采信，失效的记录（比如换过路径的残留项）会被丢掉。命中时界面状态行显示「magpie 已接管 · 路径来自 magpie」。

**第二层 —— 现场探测**（magpie 没记录时才走，约 120–190ms）

- 发行版列表：`wsl.exe -l -q`（输出是 UTF-16LE，按 0 字节比例判断后解码）。
- WSL 的 `$HOME`：`wsl.exe -d <distro> -e sh -lc 'printf %s "$HOME"'`。
- WSL 里的 opencode：`sh -lc` 里逐个 `[ -x ]` 探 `$HOME/.bun/bin/opencode`、`$HOME/.local/bin/opencode`、`$HOME/.opencode/bin/opencode`，最后 `command -v opencode`。**不能用 `existsSync` 探 UNC 上的符号链接**，对 symlink 会误报不存在。
- Windows 的 opencode：`where.exe opencode`，而且只在真正要跑 opencode 时才解析（懒加载），单纯列环境不花这个钱。

实测 `listEnvironments()` 从 126ms 降到 **6ms**。

### 为什么不用 magpie 的 MCP

`magpie-settings` MCP（`get_config` / `list_models` / `list_settings` / `set_setting` / `set_agent_model`）只暴露模型和设置，**不返回任何文件路径**；它眼里的 "opencode" 是「整个 opencode 程序」，管的是 opencode 顶层的 `model` 键，看不到 opencode 内部的十几个 subagent。`magpie ls` 能给出路径，但实测 6 秒以上，不适合每次打开界面都跑。所以路径走配置文件，agent 与模型走 opencode CLI。

## 写回规则

OpenCode 里 markdown frontmatter 的 `model` 优先级高于 `opencode.jsonc` 里的 `agents.<id>.model`（实测：两处都写时以 md 为准）。所以：

- agent 有 `~/.config/opencode/agents/*.md` 时，写那个 md 的 `model:` 行。
- 没有 md 时，写该环境全局配置 `opencode.jsonc` 的 `agents.<id>.model`。
- 两处都已经有值时，两处一起改，免得清掉一处之后另一处的旧值又冒出来。
- 用 `jsonc-parser` 的增量编辑，注释和原有排版都保留。
- 清空模型 = 删掉这个键（agent 回到继承父会话 / 内置默认），不会留下空的 `agents.<id>` 或 `agents` 壳。
- 写入前把原文件备份成 `<file>.magpie-bak`。

界面右侧的标签告诉你每个 agent 的模型现在写在哪：`md` = 该 md 里写了 model，`config` = 配置文件里写了，`继承全局` = 两处都没有。

## 模型写法

```
provider/model            # 例如 opencode/deepseek-v4.1-flash-free
provider/model#variant    # 例如 magpie/auto/glm-5.3-flash#low
```

档位下拉的候选取自该模型在 `/api/model` 里的 `variants`；模型没有档位时下拉禁用。

## 安装

```bash
magpie plugin add D:\code\omo-compat\magpie
```

装好后侧边栏插件分组里出现「OpenCode Agent 模型」。端口默认 3489，可在插件选项里改（`{"port": 3489}`）。

开发时也可以直接跑服务看界面：

```bash
cd magpie
bun install
bun index.mjs     # http://127.0.0.1:3489/
```

## HTTP 接口

所有 `/api/*` 都要求 `X-Magpie-Agents-Token`，token 每次启动随机生成，写在首页 `<meta name="magpie-agents-token">` 里；只接受 `Origin: null`（沙盒 iframe 的来源）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/environments` | Windows + 各 WSL 发行版：是否可用、opencode 路径、配置文件真实路径、是否被 magpie 接管 |
| GET | `/api/agents?env=` | agent 快照（含每个 agent 的模型来源） |
| GET | `/api/models?env=` | 可选模型与档位 |
| POST | `/api/agent` | `{env, agent, model}`，写回配置 |
| POST | `/api/reload` | 执行 `opencode reload` |

## 注意

- 改完配置后点界面上的「重载配置」，或在 OpenCode 里重开会话。
- `opencode debug agents` 的返回里没有 model 字段，所以模型是从配置文件反推的；一个 agent 完全没配模型时会显示「默认 / 继承」。
- 插件只改 `agents.<id>.model`，不碰 system、permissions 等其他字段。
