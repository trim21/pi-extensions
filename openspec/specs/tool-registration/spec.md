# tool-registration Specification

## Purpose

让本仓库的所有工具由单一扩展入口按一份配置注册与启用：选择哪一套文件 IO 工具集、哪些工具可用（可带通配与按模型的条件），都由这份配置决定，而不是靠排除整个扩展入口文件。

## Requirements

### Requirement: 单一注册入口

本仓库注册工具的全部模块 MUST 由单一扩展入口注册，`pi.extensions` 中 MUST NOT 再有各自注册工具的分入口。该入口 MUST 按配置决定注册哪些工具，并 MUST 通过工具总线（见下一条）注册。工具模块同时 MUST 保留可独立按路径加载的形态（默认导出接受 `pi` 的注册函数），使子代理仍能按声明加载最小工具集，且行为与经由入口注册时一致。

#### Scenario: 工具清单由入口产生

- **WHEN** 会话加载本扩展
- **THEN** 模型可见的工具全部来自该单一入口，不存在由其他入口重复注册的同一工具

#### Scenario: 模块仍可按路径独立加载

- **WHEN** 子代理按声明的工具名加载对应模块文件
- **THEN** 该模块注册其声明范围内的工具，行为与经由入口注册时一致

### Requirement: 工具总线

注册层 MUST 实现一个工具总线，提供：注册（按配置过滤后登记定义，并决定是否交给 pi 注册）、codemode-only 专用注册（登记一个永不交给 pi 的脚本工具）、codemode-only 执行入口、枚举（列出本次实际登记的工具定义）、按名查询、以及 `executeTool(name, args, options)`。经 codemode-only 路径注册的工具 MUST 以结构化结果作为结果：成功是 `{ ok: true; value }`（`value` 与该工具声明的 `structuredSchema` 匹配），结构化失败是 `{ ok: false; error }`；它的定义 MUST NOT 要求 pi 的 `AgentToolResult`（没有 `content` / `details`）。`executeTool` MUST 只服务有 pi 结果形状的工具：交给 pi 的普通工具，以及命中 `codemodeOnlyTools`、仍保留普通 pi 结果形状的工具；收到代码层 codemode-only 脚本工具时 MUST 返回明确的错误结果，脚本工具只能经 codemode-only 执行入口运行。codemode-only 执行入口 MUST 能执行总线上的任意工具：脚本定义（`execute` 直接返回结构化结果）原样复核后返回，普通定义取其 `structuredResult`（工具结果里没有结构化结果时给 `{ ok: false, error }`）。命中 codemode-only 配置且声明了 `structuredSchema` 的工具 MUST 只登记进总线、MUST NOT 交给 pi 注册；命中 codemode-only 但没有 `structuredSchema` 的工具 MUST 照常直接注册，MUST NOT 被隐藏。其余通过过滤的工具 MUST 照常交给 pi 注册。枚举 MUST 同时包含为 pi 注册的工具与 codemode-only 工具。`executeTool` MUST 在调用前用工具自身的参数 schema 校验参数，MUST 把校验失败与工具抛出的异常归一化成错误结果返回，MUST NOT 把异常抛给调用方；成功时 MUST 保留工具结果自身的 `isError` 标记，MUST NOT 无条件改成成功。总线 MUST 由工厂创建、状态由闭包持有，MUST NOT 使用模块级可变状态。工具总线 MUST 只包含本次实际登记（未命中无条件禁用、属于选中工具集）的工具。

#### Scenario: 按名执行已注册工具

- **WHEN** 同入口内的模块用 `executeTool` 调用某个已注册工具并传入合法参数
- **THEN** 得到该工具的执行结果，等价于模型直接调用它（包括工具自己设置的 `isError`）

#### Scenario: 参数不合法

- **WHEN** `executeTool` 收到的参数不符合该工具的 schema
- **THEN** 返回错误结果（含校验信息），不执行工具，也不抛异常

#### Scenario: 工具执行抛错

- **WHEN** 工具执行过程中抛出异常
- **THEN** 返回错误结果（含错误信息），不把异常抛给调用方

#### Scenario: 查询不到的工具

- **WHEN** `executeTool` 或按名查询收到一个未注册（或已被禁用）的工具名
- **THEN** 返回明确的「工具不可用」错误结果，不执行任何东西

#### Scenario: codemode-only 工具只登记进总线

- **WHEN** 一个声明了 `structuredSchema` 的普通工具命中 codemode-only 配置
- **THEN** 它出现在总线的枚举与按名查询里，仍保留普通 pi 结果形状，`executeTool` 能执行它，但它 MUST NOT 被交给 pi 注册

#### Scenario: 没有结构化输出的工具保持直接注册

- **WHEN** 一个没有声明 `structuredSchema` 的工具（例如 `Read`）命中 codemode-only 配置
- **THEN** 它照常交给 pi 注册、仍直接可用，并产生一条指明它没有结构化输出、未按 codemode-only 处理的警告

#### Scenario: 专用注册路径固定曝光方式

- **WHEN** 某模块调用总线的 codemode-only 注册入口注册一个工具
- **THEN** 该工具不问配置就按 codemode-only 登记：出现在总线枚举与按名查询里，codemode-only 执行入口能执行它，它 MUST NOT 被交给 pi；该入口接受的参数类型 MUST 要求工具声明 `structuredSchema`，其 `execute` MUST 直接返回结构化结果

#### Scenario: codemode-only 工具的结果是结构化结果

- **WHEN** 经 codemode-only 执行入口调用一个脚本工具
- **THEN** 成功时得到 `{ ok: true, value }`（`value` 与该工具声明的 `structuredSchema` 匹配），失败时得到 `{ ok: false, error }`；工具抛出的异常与参数校验失败 MUST 归一成 `{ ok: false, error }`，结果里没有 `content` / `details`

#### Scenario: executeTool 不执行 codemode-only 工具

- **WHEN** 用 `executeTool` 调用一个代码层注册的 codemode-only 脚本工具
- **THEN** 返回明确的错误结果（指明该工具只能经 codemode 调用），不执行工具

#### Scenario: 专用注册路径仍受禁用过滤

- **WHEN** 走 codemode-only 注册入口的工具命中 `disabledTools`（可带 `models`）
- **THEN** 它不被登记进总线、执行入口也查不到它，注册调用返回未注册

### Requirement: 启用配置

配置 MUST 读取 `~/.pi/agent/settings.json` 的 `personalExtensions` section，包含：

- `fileIo`：兜底的文件 IO 工具集，取值 `"claude-code"` 或 `"opencode"`，缺省 `"claude-code"`。
- `fileIoByModel`：可选数组，条目为 `{ models: string[], fileIo: "claude-code" | "opencode" }`，按顺序取第一条模型命中的条目覆盖 `fileIo`。
- `fileIoReadTracking`：可选布尔值，缺省 `true`；`false` 时生效的文件 IO 工具集 MUST NOT 维护 read-before-write 记账（详见下条「文件 IO 工具集的已读记账」）。
- `approvalUi`：可选值，取值 `"select"` 或 `"confirm"`，缺省 `"confirm"`；决定写保护与 bwrap 提权审批的交互模式，共享语义见 `approval-ui` capability。
- `disabledTools` / `enabledTools` / `codemodeOnlyTools`：可选数组，条目 MUST 是工具名模式字符串，或 `{ tools: string[], models?: string[] }`。工具名与模型名都用通配模式匹配；工具名按名称整体匹配；模型名 MUST 同时尝试匹配当前模型的 `model id` 与 `provider/model` 两种写法。
- `shell`：可选对象，目前只有 `env` 字段；`shell.env` MUST 是「环境变量名 → 字符串值」的映射，作为 bash 工具执行命令时的额外环境变量，生效方式见 `bwrap` capability 的「命令执行环境」要求。

工具生效规则 = 命中 `disabledTools` 且未命中 `enabledTools`；带 `models` 的条目只在当前模型命中时才参与判定。工具同时命中 `codemodeOnlyTools`、未被禁用、且声明了 `structuredSchema` 时，MUST 按 codemode-only 注册；命中 `codemodeOnlyTools` 但没有 `structuredSchema` 时 MUST 照常直接注册并产生警告。配置缺失时 MUST 使用默认值继续工作；出现非法条目，或某个工具名模式匹配不到任何工具（含被规则禁用的工具）时，MUST 产生可诊断的警告，且 MUST NOT 影响其余配置项生效。

#### Scenario: 未配置时使用默认值

- **WHEN** settings.json 没有 `personalExtensions` section
- **THEN** 注册 claude-code 那套文件 IO 工具集，维护 read-before-write 记账，审批使用 `confirm` 模式，不额外禁用任何工具，也不启用任何 codemode-only 工具，bash 命令不注入任何额外环境变量

#### Scenario: 通配匹配

- **WHEN** `disabledTools` 含 `"talk-*"`
- **THEN** 所有以 `talk-` 开头的工具都被命中，其他工具不受影响

#### Scenario: codemode-only 按模型匹配

- **WHEN** `codemodeOnlyTools` 含 `{ "tools": ["read-github-*"], "models": ["gpt-*"] }`
- **THEN** 仅在匹配 `gpt-*` 的会话里这些工具被注册为 codemode-only，其他模型下不受影响

#### Scenario: 按模型选择工具集

- **WHEN** `fileIo` 为 `claude-code` 且 `fileIoByModel` 含 `{ "models": ["glm-*"], "fileIo": "opencode" }`
- **THEN** 匹配 `glm-*` 的模型注册 opencode 那套工具（`bash` / `read` / `write` / `edit` …），其他模型注册 claude-code 那套（`Bash` / `Read` / `Write` / `Edit` …）

#### Scenario: 按模型启用

- **WHEN** `disabledTools` 含 `{ "tools": ["web_*"], "models": ["*"] }`，且 `enabledTools` 含 `{ "tools": ["web_search"], "models": ["glm-*"] }`
- **THEN** 只有在匹配 `glm-*` 的模型下 `web_search` 可用，其他模型下 `web_search` 不可用

#### Scenario: 关闭已读记账

- **WHEN** `fileIoReadTracking` 为 `false`
- **THEN** 选中的文件 IO 工具集仍完整注册（工具集合、命名与 `fileIo` / `fileIoByModel` 的选择都不变），但不再维护已读记账

#### Scenario: 选择审批 UI 模式

- **WHEN** `approvalUi` 未配置或为 `"confirm"`
- **THEN** 写保护与 bwrap 提权审批使用 `confirm` 交互（见 `approval-ui` capability）；显式设为 `"select"` 时两者都使用原有完整列表

#### Scenario: 非法取值给出警告

- **WHEN** `fileIo` 不是 `claude-code` / `opencode`，`fileIoReadTracking` 不是布尔值，`approvalUi` 不是 `select` / `confirm`，或某条目既不是字符串也不是 `{ tools, models }`
- **THEN** 该条被忽略，其余配置照常生效（`fileIoReadTracking` 非法时按 `true` 处理，`approvalUi` 非法时按 `confirm` 处理）；`fileIo` 的警告带取值，`fileIoReadTracking` / `approvalUi` 的警告指明字段路径与取值，数组条目的警告指明字段路径与下标

#### Scenario: shell.env 的非法取值给出警告

- **WHEN** `shell` 不是对象、`shell.env` 不是对象，或 `shell.env` 中某个值不是字符串
- **THEN** 该条被忽略，其余配置项照常生效，警告指明 `personalExtensions.shell.env` 的字段路径（含出问题的键名），不抛错也不影响会话启动

#### Scenario: 未知工具名给出警告

- **WHEN** 某个工具名模式匹配不到任何工具（含被规则禁用、因而没有注册的工具）
- **THEN** 该模式被忽略，其余规则照常生效，并给出指明该模式的警告

### Requirement: 文件 IO 工具集二选一

按上述规则选中的那一套文件 IO 工具集 MUST 被完整注册，另一套的任何工具 MUST NOT 注册，也 MUST NOT 出现在模型可见的工具清单里。

#### Scenario: 选择 claude-code

- **WHEN** 生效的工具集为 `claude-code`
- **THEN** 注册 `Read` / `Edit` / `Write` / `Glob` / `Grep` 等 claude-code 工具，且不注册 opencode 的 `read` / `edit` / `write` / `glob` / `grep` / `bash`

#### Scenario: 选择 opencode

- **WHEN** 生效的工具集为 `opencode`
- **THEN** 注册 opencode 那套文件与搜索工具，且不注册 claude-code 的对应工具

### Requirement: 文件 IO 工具集的已读记账

生效的文件 IO 工具集 MUST 在 `fileIoReadTracking` 为 `true`（缺省）时维护 read-before-write 记账：读取工具 MUST 记录「文件 → 读取时的内容指纹」，编辑与写入工具 MUST 要求目标文件已在本会话读过且读后未变，变更类工具的结果 MUST 带 `details.reads` 供会话重建时回放。

`fileIoReadTracking` 为 `false` 时，该工具集 MUST NOT 记录已读、MUST NOT 在工具结果里带 `details.reads`、MUST NOT 因「未读」或「读后已被改动」拒绝编辑与写入，新会话启动与树内跳转时的记账回放 MUST 成为空操作。该开关 MUST 只作用于文件 IO 工具集的这层记账，MUST NOT 改变 `fileIo` / `fileIoByModel` 的工具集选择、写保护审批（见 `write-guard`）与 `codemode` 脚本文件原语自身的语义。

#### Scenario: 缺省维持防呆

- **WHEN** 未配置 `fileIoReadTracking`，模型直接编辑一个本会话没读过的文件
- **THEN** 编辑被拒绝并提示先读，文件不变

#### Scenario: 关闭后跳过已读要求

- **WHEN** `fileIoReadTracking` 为 `false`，模型直接编辑一个本会话没读过的文件
- **THEN** 编辑照常进行，不提示先读，工具结果不带 `details.reads`

#### Scenario: 关闭后不校验读后改动

- **WHEN** `fileIoReadTracking` 为 `false`，文件在本会话读过之后被外部修改，模型再次写入
- **THEN** 写入照常进行，不因「读后已变」被拒绝（写保护审批仍照常）

#### Scenario: 关闭后不回放记账

- **WHEN** `fileIoReadTracking` 为 `false`，会话 resume / fork 或树内跳转
- **THEN** 不从历史工具结果恢复任何已读快照，也不因此影响工具可用性

#### Scenario: 子代理使用同一开关

- **WHEN** 主入口配置了 `fileIoReadTracking: false`，子代理声明了文件读写工具
- **THEN** 子代理的文件 IO 工具集同样不维护已读记账

#### Scenario: codemode 文件原语不受影响

- **WHEN** `fileIoReadTracking` 为 `false`，脚本用 `fs.write` 覆盖一个本次脚本没 `fs.read` 过的文件
- **THEN** 仍按 `codemode` 自己的规则拒绝写入

### Requirement: 工具可用性

工具可用性 MUST 在每个会话启动时判定一次：以该会话启动时的模型为条件，选出生效的工具集、算出被禁用的工具，然后注册。被禁用的工具 MUST NOT 注册，MUST NOT 出现在模型可见的工具清单与工具总线上。同一会话内切换模型 MUST NOT 改变已注册的工具集合（下一次会话启动时重新判定）。扩展 MUST NOT 通过调整 pi 的 active 工具列表来改变可用性，MUST NOT 影响其他来源（pi 的 `defaultTools`、CLI `--tools`、子代理工具白名单）对工具的选择。

#### Scenario: 无条件禁用的工具不存在

- **WHEN** `disabledTools` 含某工具名且该条目不限定模型
- **THEN** 该工具不注册，不出现在工具清单里，也不在工具总线上

#### Scenario: 模型规则按启动时的模型判定

- **WHEN** 规则命中会话启动时的模型
- **THEN** 对应工具（或整条工具集）不注册

#### Scenario: 新会话按自己的模型重新判定

- **WHEN** 用 `/new`（或 resume / fork）启动一个模型不同的会话
- **THEN** 新会话按它自己的模型注册对应工具集，与会话内切换前的那一套无关

#### Scenario: 同一会话内切换模型不改工具面

- **WHEN** 同一会话内用 `/model` 切换到另一条规则命中的模型
- **THEN** 已注册的工具集合不变；新规则在下一个会话启动时生效

#### Scenario: 不覆盖其他来源的选择

- **WHEN** 某个工具被 pi 的 `defaultTools` 或子代理工具白名单排除
- **THEN** 扩展 MUST NOT 把它重新启用或加入 active 列表

### Requirement: 注册故障隔离

单个模块的注册失败 MUST NOT 阻止其他模块注册工具。失败 MUST 以警告形式上报（含模块名与错误信息），MUST NOT 静默吞掉。

#### Scenario: 一个模块失败其他模块照常

- **WHEN** 某个模块在注册阶段抛错
- **THEN** 其余模块的工具照常注册可用，并且有一条指明该模块与错误的警告

### Requirement: 注册不建立资源

注册工具定义 MUST 只登记定义：注册本身 MUST NOT 触发工具执行路径上的资源创建（子进程、引擎连接、LSP 服务器进程、外部命令）。会话启动时因注册而额外建立的资源 MUST 为零。模块既有的资源时机不变（例如 talk 在扩展加载期打开 SQLite、aft 在会话启动期创建 bridge 池、LSP 服务在会话启动期按配置创建、codemode 在注册时编译 quickjs wasm，都是本变更之前的行为，本变更不改变它们）。

#### Scenario: 未使用的工具不产生副作用

- **WHEN** 会话启动、工具已注册，但没有任何工具调用
- **THEN** 注册过程本身没有启动外部命令或引擎连接；未使用模块不因注册而产生额外进程

### Requirement: codemode-only 工具

工具进 codemode 有两条路径，都必须以 codemode-only 形式注册（登记进工具总线、MUST NOT 交给 pi）：一是代码层调总线的 codemode-only 注册入口（曝光方式由模块自己决定，例如 gh 工具集），二是命中 `codemodeOnlyTools` 配置、未被禁用、且声明了 `structuredSchema` 的普通注册。两类工具在脚本侧的结果契约都是结构化结果（成功 `{ ok: true; value }`、结构化失败 `{ ok: false; error }`），两者都 MUST NOT 让工具出现在模型可见的工具清单与 active 工具列表里，也 MUST NOT 产生面向模型的 `promptSnippet` / `promptGuidelines`；模型仍可在 `codemode` 的工具描述里看到它的参数与返回类型声明。命中 `codemodeOnlyTools` 但没有声明 `structuredSchema` 的工具进不了 codemode，MUST NOT 被当作 codemode-only 处理——它 MUST 照常直接注册，并 MUST 产生一条指明其无结构化输出、保持直接可用的警告，避免配置意外把工具从模型面前移除。优先级是：`disabledTools` 更高——同时命中禁用与 codemode-only 时按禁用处理，既不交给 pi 也不登记进总线；其次是 schema 门控。扩展 MUST NOT 通过调整 pi 的 active 工具列表来实现 codemode-only。

#### Scenario: 不进模型可见工具清单

- **WHEN** 某工具被配置为 codemode-only
- **THEN** 该工具不出现在模型可见的工具清单与 active 列表里

#### Scenario: 禁用优先于 codemode-only

- **WHEN** 某工具同时命中 `disabledTools` 与 `codemodeOnlyTools`
- **THEN** 该工具不被注册：既不可由模型直接调用，也不在总线上

#### Scenario: 没有结构化输出的工具忽略 codemode-only

- **WHEN** 某工具命中 `codemodeOnlyTools` 但没有声明 `structuredSchema`
- **THEN** 它照常直接注册、模型仍可直接调用，且有一条说明它没有结构化输出、未按 codemode-only 处理的警告

#### Scenario: 不调整 active 列表

- **WHEN** 注册一个 codemode-only 工具
- **THEN** 扩展不调用 pi 的 active 工具设置接口，其他来源对 active 列表的选择不受影响

#### Scenario: 代码层注册的工具不受配置解锁

- **WHEN** 某工具经代码层 codemode-only 入口注册，且配置里没有提到它
- **THEN** 它仍不交给 pi；配置只能禁用（`disabledTools`），不能让它变成模型可直接调用的工具

### Requirement: 工具集不可用时的提示

工具集因环境原因不可用时（依赖缺失、平台不支持），入口路径 MUST 在会话启动时提示一次原因，MUST NOT 静默跳过。提示由该工具集的工厂在不可用时返回的模块在注册时发出，因此入口与按路径独立加载两条路径行为一致。

#### Scenario: 依赖缺失

- **WHEN** `gh` 可执行文件不在 PATH
- **THEN** 会话启动时提示一次 GitHub 只读工具已禁用及原因，且不注册这些工具

#### Scenario: 平台不支持

- **WHEN** 当前平台是 Windows（gh / spawn-agent 仅支持 POSIX）
- **THEN** 会话启动时提示一次对应工具集已禁用，且不注册这些工具

#### Scenario: 工具集可用时没有这类提示

- **WHEN** 依赖与平台都满足
- **THEN** 不产生任何不可用提示，工具照常注册

### Requirement: Zod 参数 schema 的注册路径

工具 MAY 用 Zod 声明 `parameters` 与 `structuredSchema`。总线 MUST 在注册时把 Zod schema 派生为 JSON Schema 交给 pi 与 codemode 声明渲染器（参数用输入形态，结构化输出用输出形态），MUST NOT 把 Zod 对象本身交给 pi。参数解析 MUST 由 Zod 完成：默认值、取值边界与错误信息以 Zod schema 为唯一来源，handler 的参数类型 MUST 是解析后的类型。未使用 Zod 的工具 MUST 保持原有 TypeBox 解析行为。

#### Scenario: 参数 JSON Schema 由 Zod 派生

- **WHEN** 一个工具用 Zod 声明参数，字段上带 `.default()` 与 `.min()` / `.max()`
- **THEN** 交给 pi 的 `parameters` 是派生出的 JSON Schema，包含 `description`、`default` 与边界关键字，且不含 Zod 对象本身
- **AND** codemode 声明里该字段渲染出 `@default` 与边界 tag

#### Scenario: 省略带默认值的参数

- **WHEN** 调用方省略一个在 Zod schema 上带 `.default()` 的参数
- **THEN** 工具按该默认值执行，handler 收到的该字段有值

#### Scenario: 参数越界被拒绝

- **WHEN** 调用方传入的值超出 Zod schema 声明的边界
- **THEN** 调用以参数错误结束，错误信息包含该字段的路径，工具不被执行

#### Scenario: 结构化输出按派生 schema 复核

- **WHEN** 工具返回的 `structuredResult.value` 与它声明的输出 schema 不符
- **THEN** 总线报错，而不是把值 coerce 成能通过校验的形状

#### Scenario: 未迁移的工具行为不变

- **WHEN** 某个工具仍用 TypeBox 声明参数
- **THEN** 它的注册、参数解析（含 `Value.Convert` 的隐式类型转换）与结构化结果复核与本次改动前一致

### Requirement: 工具参数的 coercion 与枚举表达

总线对工具参数的接受与拒绝结论 MUST 与 pi 对同一次模型调用的结论一致。参数的类型转换 MUST 由参数 schema 自己承担：Zod 声明的工具 MUST NOT 由总线做隐式类型转换（`"5"` 不会变成 `5`，单值不会被包成数组），需要宽松输入的工具 MUST 在 schema 上用 `z.coerce` / `booleanParam()` 之类显式声明；未迁移的 TypeBox 工具 MUST 保持原有的 `Value.Convert` 隐式转换。校验失败时的错误文本 MUST 指出出错字段的路径。只接受固定取值的参数 MUST 用 `enum` 表达取值集合，MUST NOT 用 `anyOf` / `const` 的组合（部分 provider 不支持）。

#### Scenario: 参数按 schema 声明的口径被 coerce

- **WHEN** 工具在参数 schema 上用 `z.coerce.number()` 声明一个数字参数，调用方传入 `"42"`
- **THEN** 工具收到数字 `42` 并正常执行，结论与 pi 直接调用该工具时一致

#### Scenario: 未声明转换的 Zod 参数不静默改值

- **WHEN** 参数在 Zod schema 上是 `z.string()`，调用方传入数字
- **THEN** 调用以参数错误结束，工具不被执行，参数不会被静默转成字符串

#### Scenario: TypeBox 工具仍走隐式转换

- **WHEN** 一个未迁移的工具用 TypeBox 声明 `integer` 参数，调用方传入 `"4"`
- **THEN** 工具收到数字 `4`，与本次改动前一致

#### Scenario: 校验失败错误带字段路径

- **WHEN** 参数缺少 schema 要求的必填字段
- **THEN** 错误文本包含该字段的路径，调用方不需要自己推断是哪个参数不对

#### Scenario: 固定取值集合以 enum 表达

- **WHEN** 某个工具参数只接受一组固定取值
- **THEN** 该参数的 schema 用 `enum` 列出全部取值
- **AND** codemode 生成的工具声明把它渲染成取值联合

#### Scenario: 未声明的多余参数照旧被容忍

- **WHEN** 模型给某个工具传了它的参数 schema 未声明的字段
- **THEN** 结论与本次改动前一致：此前允许多余参数的工具照常执行并忽略这些字段

#### Scenario: 结构化结果的复核不做 coercion

- **WHEN** 工具返回的 `structuredResult.value` 与它声明的 `structuredSchema` 不符
- **THEN** 总线报错，而不是先把值 coerce 成能通过校验的形状

### Requirement: 工具参数默认值

工具参数的默认值 MUST 由参数 schema 携带，且是唯一来源：省略该参数时工具 MUST 按 schema 的默认值执行，解析后的参数对该字段 MUST 有值（不是 `undefined`），工具实现 MUST NOT 再为它写一份兜底默认值。没有默认值的可选参数保持可选，解析后仍可能是 `undefined`。

#### Scenario: 省略带默认值的参数

- **WHEN** 调用方省略某个在参数 schema 上声明了默认值的参数
- **THEN** 工具按该默认值执行，而不是收到 `undefined` 或使用另一处硬编码的值

#### Scenario: 显式传值与默认值冲突

- **WHEN** 调用方显式传入该参数
- **THEN** 使用传入值，schema 的默认值不覆盖它

#### Scenario: 默认值在模型可见的声明里

- **WHEN** 工具声明渲染给模型（直接注册的 JSON Schema 或 codemode 的脚本声明）
- **THEN** 该参数的默认值可见，调用方不需要猜测省略后的取值

#### Scenario: 无默认值的可选参数

- **WHEN** 参数在 schema 上是可选的且没有声明默认值
- **THEN** 省略时工具收到 `undefined`，总线 MUST NOT 凭空补值
