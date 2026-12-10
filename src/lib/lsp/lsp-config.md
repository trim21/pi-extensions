# 配置 LSP 服务器（.pi/lsp.json）

本扩展的 LSP 层由配置驱动：**没有内置默认服务器**，一切服务器都在 lsp.json 里定义。配置解析在 `src/lib/lsp/lsp.ts`（`lspConfigSchema` / `watchConfigSchema` / 合并与校验）与 `src/lib/lsp/server-config.ts`（`serverConfigSchema`），schema 即权威文档；改代码先看这两处。

这份文档通过 `/lsp-config` 按需注入上下文，未执行该命令时不会占用会话上下文。

## 两个配置文件与合并语义

- 全局：`~/.pi/agent/lsp.json`（所有项目的基底）
- 本地：`<项目根>/.pi/lsp.json`（本地覆盖；常被 gitignore，只在本机生效）

合并是**纯函数**（`mergeConfig(global, local)`），规则：

| 段                   | 合并方式                                                                                                                                                                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 顶层其余字段         | 本地覆盖全局（浅合并）                                                                                                                                                                                                                          |
| `servers`            | 按服务器 id **整条覆盖**：本地写某个 id 会替换全局同 id 的整条记录，**不是字段级合并**。只改一个字段（如补 `initializationOptions`）也必须把 `include`/`rootMarkers`/`workingDir`/`bin`/`args`/`languageIdByExtension` 全部带上，否则丢全局字段 |
| `watch`              | 字段级合并：全局为基底、本地逐字段覆盖；`ignore` 两侧**并集去重**（全局在前），本地写 watch 段不会清掉全局 ignore                                                                                                                               |
| 某段全局本地都未出现 | 保持缺失（调用方用 `...(watch && { watch })` 省略键，不要输出空对象）                                                                                                                                                                           |

配置经 typebox 校验：字段类型不符、非法时长格式、per-server `workingDir` 与 `rootMarkers` 同现等在读取时**直接抛错**；schema 外的未知字段（含历史遗留字段如 `cwd`）**不拒绝**，以 warning notify 逐个上报。`version` 当前为 1。

## 顶层字段速查

```
version / servers / enabled / disabled / watch / maxOpenDocuments /
diagnosticsDebounceMs / diagnosticsDocumentWaitTimeoutMs / diagnosticsSilentWaitTimeoutMs /
diagnosticsFullWaitTimeoutMs / diagnosticsRequestTimeoutMs / initializeTimeoutMs
```

- `enabled`：只启用列出的服务器 id（缺省 = 全部启用）；`disabled`：从启用集中排除
- 时长字段：毫秒数字，或带单位的字符串（`"300ms"` / `"5s"` / `"1m"` / `"2h"`，空单位按 ms）；默认值见 `clientDefaults`（client.ts）：debounce 150ms、document 等待 5s、安静期 1.5s、full 等待 10s、pull 请求 3s、initialize 45s、`maxOpenDocuments` 32
- `diagnosticsSilentWaitTimeoutMs`：只用于「该文档上一份诊断为空」的情形——内容变化后最多只等这段安静期，不再等满 `diagnosticsDocumentWaitTimeoutMs`。typescript-language-server 在诊断集合空→空时不重复推送且不实现 pull 诊断，这类文档等满整个窗口也只会得到同样的「无诊断」，白等一次编辑；集合变成非空时服务器必定推送，所以调小它不会漏掉变更引入的错误，调大则更保守（默认 1.5s，约等于实测热态推送延迟的三倍）。设为不小于 `diagnosticsDocumentWaitTimeoutMs` 即等价于不做这个缩短
- `watch`：`enabled` / `debounceMs`（缺省 300）/ `maxBatch`（缺省 500）/ `ignore`（glob，相对**每个被监听的项目根**的 POSIX 路径）/ `useGitignore`（缺省 `true`）。注意 `flushMs` 只在默认值里、**不可配**
- 内置忽略（无法关闭，`ignore` 是在此之上追加）：`node_modules`、`.git`、`dist`、`build`、`.venv`、`venv`、`target`、`coverage`，以及常见缓存目录 `__pycache__`、`.mypy_cache`、`.pytest_cache`、`.ruff_cache`、`.cache`、`.next`、`.turbo`、`.gradle`、`.tox`、`.nox`、`.idea`。`out` / `bin` / `obj` 不默认排除（可能是源码目录）
- `useGitignore`：对每个监听 root 执行 `git ls-files --others --ignored --exclude-standard --directory`，把 git 判定为**整体忽略的目录**排除在监听范围外（内核层不建 watch，不是只减少投递）。只排除目录，不排除单个被忽略文件；非 git 仓库 / git 失败 / 超时（3s）静默退回内置忽略。被 gitignore 的生成产物（`out/`、生成的 `.d.ts`）因此不再触发 LSP 事件，需要时设 `false`。`.gitignore` 变更会自动重建该 root 的监听器，`.git/info/exclude` 与全局 excludesfile 的变更需要 `/lsp-reload`
- `pollingFallback` / `pollingIntervalMs`：inotify 订阅因 ENOSPC / EMFILE 失败时，缺省（`pollingFallback: true`）改用快照轮询继续投递事件，间隔 `pollingIntervalMs`（缺省 5000，支持 `"5s"` 写法）。轮询每轮全树扫描，CPU / IO 成本高于 inotify，事件延迟最多一个间隔；快照在系统临时目录、监听器停止时删除。`pollingFallback: false` 时恢复旧行为（停用该 root）。调大 `fs.inotify.max_user_watches` 后 `/lsp-reload` 可回到事件驱动
- 监听范围不是整个 cwd，而是**当前活跃服务器 client 的项目根**：root 在 cwd 内就只监听 root（被其他 root 包含的 root 不重复监听，root 是 cwd 的祖先时退化为 cwd）；没有活跃 client 就不监听。因此容器 cwd（`~/projects` 下多个仓库）里只有活跃服务器所在的项目会被 watch；`ignore` 的匹配基准也随之是各自的项目根。资源耗尽（ENOSPC）时该 root 的监听器会停止并提示一次，调大 `fs.inotify.max_user_watches` 后跑 `/lsp-reload` 重试

## servers.<id> 字段

| 字段                                     | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `include`                                | 文件 glob（相对项目根或调用 cwd，任一命中即可）；缺省匹配所有文件                                                                                                                                                                                                                                                                                                                                                                                               |
| `kind`                                   | `language`（缺省）或 `linter`。rename / inspect 等符号级功能**只面向 `language`**；linter 只参与诊断                                                                                                                                                                                                                                                                                                                                                            |
| `rootMarkers`                            | 项目根标记文件名数组（精确匹配，目录名亦可，如 `pyproject.toml` / `go.mod` / `.git`）：从调用 cwd 沿文件路径向下查找，第一个含标记的目录即 LSP root（cwd 自身命中即 cwd），未命中回退 cwd。**与 `workingDir` 互斥**（同现报配置错误）                                                                                                                                                                                                                           |
| `workingDir`                             | 服务器工作目录（即 LSP root）：绝对路径或相对调用 cwd 的路径；缺省即调用 cwd。文件必须位于该目录内才会由本服务器处理；spawn 工作目录与 rootUri 均用它。**与 `rootMarkers` 互斥**                                                                                                                                                                                                                                                                                |
| `bin`                                    | 可执行文件：绝对路径、相对调用 cwd 的路径、或仅名字（项目工作区优先，PATH 兜底）                                                                                                                                                                                                                                                                                                                                                                                |
| `args`                                   | 启动参数数组                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `setup`                                  | 启动前**无条件执行**的准备命令（argv 直接执行、不经 shell，每项支持 `{root}`/`{cwd}` 模板与 `${VAR}` 插值；cwd 为服务器 root，环境含解析后的 `env`）：用于补装可执行文件（如 rust-analyzer 要 `rustup component add rust-analyzer`，binary 能解析到时组件也可能未装）；binary 能解析到时**也执行**，命令须幂等（每次启动、每个 root 实例都会跑）；stdout 忽略。失败（spawn 错误 / 非零退出）或执行后 `bin` 仍解析不到即启动失败并报错（含命令、退出码、stderr） |
| `env`                                    | 追加的环境变量：string 值支持 `{root}`/`{cwd}` 与 `${VAR}` 插值；`{ "sh": ["cmd","arg"] }` 启动时执行命令取 stdout（非零退出/空输出 → 启动失败并报错）                                                                                                                                                                                                                                                                                                          |
| `languageIdByExtension`                  | 扩展名（含点）→ languageId；缺省回退内置映射（见 `src/lib/lsp/language.ts`，覆盖主流语言）                                                                                                                                                                                                                                                                                                                                                                      |
| `startupTimeoutMs` / `diagnosticsWaitMs` | 覆盖该服务器的初始化握手 / 写文件后诊断等待（缺省用全局配置与 client 默认）                                                                                                                                                                                                                                                                                                                                                                                     |
| `initializationOptions`                  | 透传给 initialize 请求；字符串值支持 `${VAR}` / `${VAR:-default}`（读 process env，**不支持 `{root}`/`{cwd}` 模板**）                                                                                                                                                                                                                                                                                                                                           |
| `initializationOptionsCommand`           | 启动时执行命令计算 `initializationOptions`（argv 直接执行、不经 shell，每项支持 `{root}`/`{cwd}` 模板与 `${VAR}` 插值）：命令以服务器 root 为 cwd、环境含解析后的 `env`（可读 `env` 的 `{sh}` 结果）与 `PI_SESSION_ID`；stdout 必须是 JSON 对象，与静态 `initializationOptions` **深合并（命令优先）**，失败（非零退出 / 空输出 / 非 JSON 对象）即启动失败                                                                                                      |
| `settings`                               | `workspace/didChangeConfiguration` 与 `workspace/configuration` 请求的负载；缺省回退 `initializationOptions`                                                                                                                                                                                                                                                                                                                                                    |

### initializationOptionsCommand 插件契约

`initializationOptionsCommand` 是启动时执行的小脚本（如随包提供的 `typescript-options.mjs`），用来现算服务器初始化参数。约定：

- argv 直接执行、不经 shell；每项支持 `{root}` / `{cwd}` 模板与 `${VAR}` / `${VAR:-default}` 插值。
- cwd 为该服务器的项目根；环境为 process env 叠加已解析的 `env`，并额外提供 `PI_SESSION_ID`（当前 pi 会话 id，与 pi Bash 工具导出的变量同名）。
- `PI_SESSION_ID` 只注入该命令：`setup`、`env` 的 `{sh}` 与语言服务器进程都读不到系统注入的值。静态 `initializationOptions` 的 `${PI_SESSION_ID}` 插值同样可用。
- stdout 必须是 JSON 对象，与静态 `initializationOptions` 深合并（命令输出优先、嵌套纯对象递归）；空输出、非零退出、非 JSON 对象都会让该服务器启动失败并报错。
- 需要按会话区分缓存或进程外状态时，直接在脚本里读 `process.env.PI_SESSION_ID`。

## 子目录项目：rootMarkers

cwd 本身不是项目根、其下并列多个独立项目时（如 `~/projects/a`、`~/projects/b`），用 `rootMarkers` 让服务器按各自项目根启动，不必为每个项目写一条 server 配置：

```json
{
  "servers": {
    "pyright": {
      "include": ["**/*.py", "**/*.pyi"],
      "rootMarkers": ["pyproject.toml", "setup.py", "pyrightconfig.json"],
      "bin": "pyright-langserver",
      "args": ["--stdio"],
      "languageIdByExtension": { ".py": "python", ".pyi": "python" }
    }
  }
}
```

- 解析规则：从调用 cwd 沿文件路径向下找**第一个（最外层）**含任一标记的目录；cwd 是 `~/projects` 时，`~/projects/a/src/x.py` + `~/projects/a/pyproject.toml` → root 是 `~/projects/a`。cwd 自身含标记（仓库根有 `pyproject.toml`）时 root 恒为 cwd，`rootMarkers` 不起作用。
- 路径上没有命中时回退调用 cwd；搜索**不越过 cwd**（只看 cwd 及其后代）。
- 取最外层而不是离文件最近：tsserver 的 tsconfig 搜索从文件向上但**被 LSP root 截断**，root 比根 tsconfig 更深会让根配置完全加载不到；取最外层则更深的 tsconfig 仍由服务器自己向上找到。因此**不支持按子包定位**（每个 package 独立 root）——需要时用 `workingDir` 单条配置。
- 标记是**精确文件名**（目录名也可，如 `.git`），不支持 glob（C# `*.csproj` 这类暂不可用）。
- 同一服务器可为不同 root 各启动一个进程：`bin` 解析、`env` 的 `{root}`、项目工作区查找（`node_modules/.bin`、`.venv/bin`）都按各自 root 生效；footer status 与启动失败记录也按 root 分别显示。`/lsp-reload <id>` 会重启该服务器的所有 root 实例。
- 与 `workingDir` 互斥：需要固定单一 root 时用 `workingDir`，需要按子项目自动定位时用 `rootMarkers`，不要同时写。

## Example

`~/.pi/agent/lsp.json` 可直接作为从零搭建的参考：七种服务器全部显式声明（无内置默认服务器），pyright / typescript 用 `rootMarkers` 支持子目录项目，actions 用 `env.sh` 启动时现取 token。

```json
{
  "initializeTimeoutMs": "1m",
  "diagnosticsDocumentWaitTimeoutMs": "5s",
  "watch": {
    "ignore": ["**/.pdm-build"]
  },
  "servers": {
    "rust-analyzer": {
      "include": ["**/*.rs"],
      "bin": "rust-analyzer",
      "args": [],
      "setup": ["rustup", "component", "add", "rust-analyzer"],
      "languageIdByExtension": { ".rs": "rust" }
    },
    "go": {
      "include": ["**/*.go", "**/go.mod", "**/go.work"],
      "bin": "gopls",
      "args": ["serve"],
      "languageIdByExtension": { ".go": "go" }
    },
    "pyright": {
      "include": ["**/*.py", "**/*.pyi"],
      "rootMarkers": ["pyproject.toml", "pyrightconfig.json"],
      "bin": "pyright-langserver",
      "args": ["--stdio"],
      "languageIdByExtension": { ".py": "python", ".pyi": "python" }
    },
    "ruff": {
      "include": ["**/*.pyi?"],
      "bin": "ruff",
      "args": ["server"],
      "languageIdByExtension": { ".py": "python", ".pyi": "python" }
    },
    "typescript": {
      "include": ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
      "rootMarkers": ["package.json", "tsconfig.json"],
      "bin": "typescript-language-server",
      "args": ["--stdio"],
      "languageIdByExtension": {
        ".ts": "typescript",
        ".tsx": "typescriptreact",
        ".js": "javascript",
        ".jsx": "javascriptreact",
        ".mjs": "javascript",
        ".cjs": "javascript",
        ".mts": "typescript",
        ".cts": "typescript"
      }
    },
    "yaml": {
      "include": ["**/*.{yml,yaml}"],
      "bin": "yaml-language-server",
      "args": ["--stdio"],
      "languageIdByExtension": { ".yml": "yaml", ".yaml": "yaml" }
    },
    "actions": {
      "include": ["**/.github/workflows/*.ya?ml"],
      "bin": "actions-languageserver",
      "args": ["--stdio"],
      "env": {
        "GITHUB_TOKEN": { "sh": ["gh", "auth", "token"] }
      },
      "initializationOptions": {
        "sessionToken": "${GITHUB_TOKEN}"
      }
    }
  }
}
```

## typescript-language-server：TS 从哪来（易踩坑）

typescript-language-server **不内置 TypeScript**（零依赖）。启动时按下面顺序找一个可用的 tsserver，**全找不到就在 initialize 阶段报错退出**：

1. `initializationOptions.tsserver.path`（UserSetting，优先级最高）
2. workspace 探测：`<项目根>/node_modules/typescript/lib/tsserver.js`
3. 自身 `require.resolve('typescript')`（即它安装位置能解析到的 typescript）

`tsserver.path` 必须指向 **`typescript/lib/tsserver.js` 或 `typescript/lib/` 目录的绝对路径**（或 PATH 可执行名）；因为初始化字符串不支持 `{root}` 模板，无法用相对 workspace 的表达式。

**alias 依赖坑**：当项目把 typescript 写成 `npm:@typescript/typescript6`（alias stub）时，`node_modules/typescript/lib/` 下只有转发 stub（`typescript.js`/`tsserverlibrary.js`/`tsc.js`），**没有 `tsserver.js`** → workspace 探测失效。真实 tsserver 在哪取决于包管理器与链接方式：

| 布局                    | 真实 tsserver 位置                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 标准 typescript 依赖    | `<root>/node_modules/typescript/lib/tsserver.js`（workspace 探测即命中，不需要任何配置）                                                              |
| npm 提升 / pnpm hoisted | `node_modules/@typescript/<包>/lib/tsserver.js`（如 `@typescript/old`，是 shim 自己的依赖被提到顶层）                                                 |
| npm 嵌套                | `node_modules/typescript/node_modules/@typescript/<包>/lib/tsserver.js`（顶层放不下时 shim 的依赖嵌在它下面）                                         |
| pnpm store              | `node_modules/.pnpm/{typescript@<版本>,@typescript+<包>@<版本>}/node_modules/{typescript,@typescript/<包>}/lib/tsserver.js`（含带 peer 后缀的目录名） |

`@typescript/native`（typescript@7）是 native 包、**没有 `tsserver.js`**，不能当候选；TS6 项目要的是 `@typescript/old` 里的那份。

不用自己写脚本：扩展随包提供 `bin/typescript-options.mjs`（纯 node 内置模块、无依赖、无需构建），它按上表的布局现算路径，标准依赖命中时输出 `{}`（不覆盖，版本随项目走），找不到也输出 `{}`。把它复制到本机固定位置，然后在 server 上配一行：

```bash
cp <package>/bin/typescript-options.mjs ~/.pi/agent/lsp/typescript-options.mjs
```

```json
"initializationOptionsCommand": ["node", "/home/<user>/.pi/agent/lsp/typescript-options.mjs"]
```

命令的 argv 只支持 `{root}` / `{cwd}` 模板与 `${VAR}` 插值，没有指向包内路径的模板，所以这里写绝对路径；脚本升级后重新复制一次。

因为 servers 按 id 整条覆盖，本地 `.pi/lsp.json` 里写 `typescript` 要写完整条目（否则全局那条被整体替换）：

```json
{
  "servers": {
    "typescript": {
      "include": ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
      "bin": "typescript-language-server",
      "args": ["--stdio"],
      "languageIdByExtension": {
        ".ts": "typescript",
        ".tsx": "typescriptreact",
        ".js": "javascript",
        ".jsx": "javascriptreact"
      },
      "initializationOptionsCommand": ["node", "/home/<user>/.pi/agent/lsp/typescript-options.mjs"]
    }
  }
}
```

只在某台机器上临时用、路径不常变时，也可以直接写静态值（同样要整条覆盖）：

```json
"initializationOptions": {
  "tsserver": { "path": "/abs/path/node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/lib/tsserver.js" }
}
```

## 服务器启动失败的行为（改了配置后怎么验证）

- 启动失败（binary 缺失 / initialize 拒绝）会**主动 notify 报错**（server id、root、原因、提示 `/lsp-reload <id>`），不需要等请求方触发
- 失败进入 60s 冷却：冷却内该服务器被跳过，**冷却过后下次触碰自动重试**——修复配置后不用重启 agent，等冷却过即可，或立即 `/lsp-reload <id>` 重启指定服务器（同时清除失败记录）
- 命令：`/lsp-reload <id>`（重启单个）、`/lsp-reload`（无参：重读配置并重启全部）、`/lsp-stop`（停全部并禁用）、`/lsp-start`（重新启用）

## 生效时机

- 配置在 `session_start` 预读并**按 cwd 缓存**：cwd 变化或 `/lsp-reload`（单个或无参）时重读。改配置后用 `/lsp-reload` 让全部或单个服务器换新配置（已启动的进程随之重启）
- `session_start` 时若 enabled 服务器数为 0 则不创建 service，之后从无到有地启用需要重启 agent

## 常见排查

| 现象                                                                          | 原因与修法                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| notify `failed to start …: binary not found`                                  | `bin` 不在 PATH（测试场景二进制缺失时整组跳过）                                                                                                                                                                             |
| `… provides no tsserver.js. No other valid TypeScript installation was found` | workspace 的 `node_modules/typescript` 是 alias stub：复制随包脚本 `bin/typescript-options.mjs` 到 `~/.pi/agent/lsp/` 并在该 server 上配 `initializationOptionsCommand`，或直接写静态 `initializationOptions.tsserver.path` |
| notify `failed to start …: initializationOptions command …`                   | 脚本非零退出 / 空输出 / stdout 不是 JSON 对象（报错里带具体命令、退出码与 stderr）                                                                                                                                          |
| 诊断一直为空且无任何报错                                                      | 服务器没匹配到文件（`include`/扩展名）、在 broken 冷却中、或文件在调用 cwd 之外（LSP 只在工作目录内启用）                                                                                                                   |
| 读取配置直接抛错                                                              | typebox 严格校验拒绝：字段类型不符 / 非法时长格式（未知字段只是 warning，不拒绝）                                                                                                                                           |
