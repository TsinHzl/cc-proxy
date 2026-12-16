<p align="center">
  <b>简体中文</b> | <a href="README.en.md">English</a>
</p>

# cc-proxy

claude code 本地代理：让直连 Anthropic API / 任意第三方网关的 Claude Code 会话，
也能实时展示深度思考文案（`💭 Thinking` 暗色逐行流式渲染，移植自 agy-cc-proxy）。
流式结束后自动折叠为 Claude Code 原生可折叠 thinking 块，可随时展开。

![Thinking 渲染效果](docs/screenshot-thinking.png)

## 安装

前置要求：

- Node.js ≥ 18
- 已安装 Claude Code CLI（`claude` 命令可用）

```bash
git clone https://github.com/TsinHzl/cc-proxy.git cc-proxy && cd cc-proxy
npm link          # 把 claude-proxy / cc-proxy 两个命令注册到全局 PATH
```

仓库内另提供一键脚本（校验 Node ≥ 18 与 npm、执行 `npm link`，并在安装后验证命令可用）：

```bash
./install.sh      # 等价 npm link + 前置检查 + 安装验证
./uninstall.sh    # 等价 npm unlink -g cc-proxy，保留 ~/.cc-proxy 数据
```

免 clone 直装（npm 拉取 GitHub master 全局安装，更新时重跑同一命令）：

```bash
npm install -g github:TsinHzl/cc-proxy
```

验证：

```bash
claude-proxy --version    # 输出代理自身版本号（如 claude-proxy 1.0.0）即安装成功
```

更新：

安装方式为 `npm link`（软链到本仓库目录），更新代码后无需重新注册：

```bash
cd cc-proxy
git pull          # 拉取最新代码，立即生效
```

> 若上游发布的版本有结构变化，拉取后可再执行一次 `npm link` 兜底。

卸载：

```bash
npm unlink -g cc-proxy
```

> 不想全局注册时，可直接 `node bin/claude-proxy.js` 运行，效果一致。

## 使用

```bash
cc-proxy                    # 起代理并进入交互式 Claude Code
claude-proxy                # 等价命令
cc-proxy -v                 # 查看代理版本号后退出
cc-proxy -c                 # 参数原样透传给 claude（此处为 --continue）
cc-proxy -p "解释这段代码"    # 非交互模式同样可用
```

`--version` / `-v` 与 `--setting` 均为短路命令：只打印版本或只启动设置页，不启动代理、不 spawn claude。

命令行为：

1. 在 127.0.0.1 起一个本地透明代理（随机可用端口）
2. 注入 `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` 后 spawn `claude`（全部参数/stdio 透传）
3. claude 退出后代理随之退出（退出码透传），同步 flush 运行时快照（上游状态 /
   使用日志）；文本总结（请求数 / 输入 / 输出 / 缓存读写 tokens / 缓存命中率，
   以及 TTFT 与总耗时 p50/p95、最慢 5 条）仅在 `CC_PROXY_LOG=1` 时打印到 stderr

### 指定上游

代理把请求转发到**启动它时**的 `ANTHROPIC_BASE_URL`；未设置则用官方 `https://api.anthropic.com`。

```bash
# 官方 API
cc-proxy

# 第三方网关（base URL 的路径前缀会原样拼接）
ANTHROPIC_BASE_URL=https://gw.example.com/api cc-proxy
```

> 代理会先把该变量保存为转发目标，再替换为本地地址传给 claude，因此原有配置不会丢失。

### 使用仅支持 OpenAI 协议的上游

1. 在启动代理的环境中设置 `ANTHROPIC_BASE_URL` 和独立密钥变量（如 `CC_PROXY_OPENAI_KEY_MAIN`）。不要把实际密钥填入设置页。请使用可信的 HTTPS 地址；明文 HTTP 会暴露凭据。
2. 运行 `cc-proxy --setting`，在「上游协议」添加与主地址或某个 `upstreams` 地址完全匹配的规则。选择 Chat Completions 或 Responses，填写变量名及模型映射（每行 `请求模型=实际模型`）。可只填兜底模型，让所有请求使用它。
3. 点击「保存规则」，开启「OpenAI 协议转换」，重新启动 `cc-proxy`。规则不新增连接。精确模型映射优先，未命中才用本条兜底；缺密钥、没有适用模型或关闭开关时，跳过该 OpenAI 目标。

填写基础地址而非完整接口。根地址或路径前缀后追加 `/v1/chat/completions` 或 `/v1/responses`；末尾已有 `/v1` 不重复追加。匹配忽略默认端口与尾斜杠，但不继承父路径。未匹配地址按原生 Anthropic 转发，可能携带 CC 凭据，启动前请核对地址。OpenAI 目标不继承 CC 或备用上游的认证头。

仅转换 CC 的 `POST /v1/messages`。支持 JSON、SSE、客户端函数工具和图片。Chat 的工具图片改作附带调用 ID 的用户消息；Responses 保留图文工具结果。模型须支持相应能力。PDF、服务端专有工具、结构化输出格式不在支持范围；不转发原生 thinking、effort 和缓存提示。不支持的请求只尝试合格目标；`count_tokens` 等其他路径只走原生目标，无可用目标时返回错误。上游未返回用量时不记账。

### 多上游故障转移

在 `~/.cc-proxy/config.json` 中配置 `upstreams` 数组可启用备用上游（启动时读取一次并固定）：

```json
{
  "upstreams": [
    { "name": "backup-a", "baseUrl": "https://gw-a.example.com/api", "headers": { "x-api-key": "sk-a" } },
    { "name": "backup-b", "baseUrl": "https://gw-b.example.com" }
  ]
}
```

候选顺序：主上游（`ANTHROPIC_BASE_URL`）→ `upstreams` 数组各项。主上游对
502/503/529 做同上游重试（1s/2s/4s）耗尽，或遇到 429/500（立即切换）、连接级失败
（同上游重试耗尽）后，切到下一个候选上游，并合并该项 `headers`（如各自的 API
key）。全部上游失败时，客户端收到最后一个错误响应。`name` 缺省取 host；
`baseUrl` 路径前缀拼接规则与主上游一致。

备用上游并非严格按配置顺序：健康样本 ≥3 条时按**成功率降序、TTFT p50 升序**
重排；主上游处于 `open` 时备用前置。样本不足的上游保持原序兜底，避免少量
样本误导选路。

> `headers` 中的密钥仅保存在 `~/.cc-proxy/config.json`（文件权限 0600），不打印
> 到日志。启动横幅与切换事件通过 `CC_PROXY_LOG=1` 可见，默认静默。未配置
> `upstreams` 时行为与现状完全一致。

熔断保护：某上游连续失败 ≥3 次后进入 `open`（选路跳过，设置页显示「熔断中」
徽标及剩余冷却秒数），30s 冷却后下一个请求作为 `half-open` 探测放行——成功则
恢复、失败则重新熔断。全部上游均熔断时忽略熔断按原顺序尝试（熔断不是最终否决）。
熔断状态始终记录并在「上游状态」面板展示；未配置 `upstreams` 时没有可切换对象，
熔断不参与选路（单上游行为不变）。

### 渲染效果

仅当客户端 UA 以 `claude-cli` / `claude-code` 开头（后接 `/`、空白或结束）时生效。
流式阶段 thinking 块会被改写为：

```
💭 Thinking
逐行的思考内容（暗色显示）
```

每个思考块结束时追加一行时长摘要（`💭 Thought for 12s`，≥60s 显示 `1m16s`）。
紧接着在同一索引位置**回写为原生 thinking 块**（含上游签名），Claude Code 会将其
渲染为默认折叠的 `Thought for Xs` 条目，按 <kbd>Ctrl</kbd>+<kbd>O</kbd> 可展开 /
折叠。这样既保留了逐行流式的观感，又不给正文留下展开的静态文本。

其他客户端（curl、各语言 SDK 等）流量原样透传，不做任何改写，也**不计入本地
用量统计**；它们仍会出现在「使用日志」标签页的「上游状态」「使用日志」看板，但不参与会话延迟汇总。

多轮对话中，历史消息里已渲染的思考文本会在转发前剥离，避免上下文膨胀；缺少
有效 `signature` 的 thinking 块会被直接丢弃，避免第三方网关回传时触发上游签名
校验错误。

单块思考文本上限 256KB、整条响应上限 1MB；超限的块停止接收剩余内容，已流式输出过
预览的块在收尾时仍用已缓冲内容回写为可折叠 thinking 块，不中断流。

### 设置页

```bash
cc-proxy --setting
```

启动仅监听 `127.0.0.1` 的临时 Web 设置服务，并自动打开默认浏览器。页面包含六个开关与三个只读看板：

- `Suggestion Mode 输入建议转发`：默认关闭；开启后把输入建议请求转发上游并额外消耗 token。可配置目标上游列表，每个目标上游可覆盖为「强制转发 / 强制拦截」，未命中条目按全局开关。
- `思考内容文本化展示`：默认开启；关闭后恢复 Claude Code 原生折叠 Thinking 块。
- `Effort 覆写`：默认开启（high）；原生 Anthropic 请求以所选档位转发，可按上游指定独立档位，未命中按全局档位覆写。
- `OpenAI 协议转换`：默认关闭；为已配置的上游选择协议、密钥环境变量名和模型映射。
- `系统提示词覆写`：默认关闭；开启后所有请求的 system 提示词被替换为输入框内容。
- `用量展示缩放`：默认关闭；开启后按比例缩放返回给 Claude Code 的上下文用量（详见下方小节）。

页面顶部提供「设置」与「使用日志」两个标签：设置项留在「设置」，三个只读看板集中展示在「使用日志」。三个看板各自独立请求，数据来自代理运行时快照，不参与保存：

- **用量看板（近 30 天）**：今日 / 七天 / 一个月三个时间维度切换、每日柱状图、按模型统计、缓存命中率与费用估算、分级告警红点，以及 CSV / JSON 导出（详见下方小节）。
- **上游状态**：各上游成功率、TTFT p50/p95、请求与失败次数、熔断徽标，以及最近 20 条故障转移事件。
- **使用日志**：本地持久化的请求元数据（时间 / 状态 / 上游 / Base URL / 模型 / TTFT / 标记），支持 Base URL 下拉精确筛选与分页，点击行可展开脱敏后的头摘要。

看板接口为 `GET /api/usage`、`GET /api/upstream-health`、`GET /api/usage-logs`；任一失败时静默降级为占位文案（「用量数据不可用」「上游状态不可用」「使用日志不可用」），绝不阻断设置功能。

完整接口清单：

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/` | 设置页 HTML（注入一次性 bootstrap nonce） |
| `POST` | `/api/bootstrap` | 用 nonce 兑换会话 token（30s 有效、仅可用一次） |
| `GET` | `/api/session` | SSE 租约（心跳 10s） |
| `GET` / `PATCH` | `/api/settings` | 读取 / 写入设置（PATCH 仅允许白名单内的设置字段） |
| `GET` | `/api/captured-system-prompt` | 读取已捕获的 CC 默认系统提示词 |
| `GET` | `/api/usage` | 近 30 天用量明细 |
| `GET` | `/api/usage/export?format=csv\|json` | 导出用量 |
| `GET` | `/api/upstream-health` | 上游健康快照 |
| `GET` | `/api/usage-logs?baseUrl=&page=&pageSize=` | 使用日志分页查询（Base URL 精确筛选） |

> 设置页可编辑六个开关及对应规则；`upstreams`、`alerts`、`usageAlert`、
> `models` 以及保留字段 `thinkingWindow` 需手改 `config.json`。

开关即时保存，协议规则点击「保存规则」后保存。配置原子写入 `~/.cc-proxy/config.json`，下次启动代理会话生效。新文件权限为 `0600`，更新时保留原权限。初始化和保存期间禁用控件；保存失败时回滚至服务端最近返回的设置。

配置键与页面区块对应如下（`~/.cc-proxy/config.json`）：

| 配置键 | 默认值 | 页面可编辑 |
|---|---|---|
| `forwardSuggestionMode` | `{ enabled: false, baseUrls: [] }` | ✅ |
| `thinkingAsText` | `true` | ✅ |
| `effortOverride` | `{ enabled: true, level: 'high', baseUrls: [], omitTopLevelBaseUrls: [] }` | ✅ |
| `systemPromptOverride` | `{ enabled: false, prompt: '' }` | ✅ |
| `usageScale` | `{ enabled: false, ratio: 1.0, baseUrls: [] }` | ✅ |
| `openaiAdapter` | `{ enabled: false, baseUrls: [] }` | ✅ |
| `upstreams` | `[]` | ❌ |
| `alerts` | `{ dailyTokens: 0, dailyCost: 0 }` | ❌ |
| `usageAlert` | `{ warnThreshold: 0.8, limitThreshold: 1.0 }` | ❌ |
| `models` | `{}` | ❌ |
| `thinkingWindow` | `{ enabled: false, lines: 10 }` | ❌（**保留字段，当前版本无消费方**） |

#### 系统提示词覆写

开启后，代理把所有 Claude Code 请求中的 `system` 字段替换为输入框里的自定义提示词（默认关闭时字节透传，与原行为一致）。要点：

- **预填**：首次开启且输入框为空时，页面自动拉取代理从真实请求捕获的 CC 默认系统提示词（落盘 `~/.cc-proxy/captured-system-prompt.json`，始终记录覆写前的原始值）作为起点；无捕获数据时保持为空，不报错。
- **模板**：下拉提供「营销文案 / 写作助手 / 产品经理 / 数据分析师 / 翻译专家」五条预置角色模板（均为完整结构：角色定义 + 行为准则 + 工作流程 + 输出规范 + 会话指引，含细分场景规则、输出格式约定与禁区约束），选择后仅填入输入框，修改后失焦保存。
- **空提示词不生效**：`enabled` 为 true 但提示词为空时覆写按 no-op 处理，不会产生空 system 的破坏性请求。
- **原无 system 不补写**：请求体不含 `system` 字段时按字节透传，不主动注入提示词。
- **功能完整性警示**：CC 内置工具/技能说明依赖系统提示词，覆写后可能失效，请自行评估。
- 提示词上限 256KB（UTF-8 字节），设置 API 正文上限相应为 320KB。

#### Effort 覆写

```json
{
  "effortOverride": {
    "enabled": true,
    "level": "high",
    "baseUrls": [
      "https://a.example.com",
      { "url": "https://gateway.example.com/api", "level": "max", "label": "主力网关" }
    ],
    "omitTopLevelBaseUrls": ["https://opencode.ai/inference/go/anthropic"]
  }
}
```

开启覆写后，代理默认将 `output_config.effort` 和顶层 `effort` 都写为配置档位。

使用拒绝顶层 `effort` 的网关时，在 `cc-proxy --setting` →「Effort 覆写」→「省略顶层 effort 的上游 Base URL」中添加地址，保存后重新启动会话。该列表（`omitTopLevelBaseUrls`）按与 `baseUrls` 相同的规则独立匹配，无需重复填写档位列表。命中时连客户端自带的顶层 `effort` 也会移除，保留 `output_config.effort`。留空或未命中时仍写入两处；关闭覆写或使用 OpenAI 协议适配时不处理。

- **默认开启且为 high**：出厂即为 `enabled: true` / `level: high`，即未配置也统一以 high 转发；关闭后按字节透传，恢复 CC 本地档位。
- **档位可选**：`low` / `medium` / `high` / `xhigh` / `max` / `ultracode`；非法值回退 `high`。
- **定向覆写（`baseUrls`）**：默认 `[]`，此时开启即对**所有**上游覆写。配置非空列表后，命中列表项的上游收到该条目指定的档位；**未命中任何条目的上游仍按全局 `level` 覆写**（与列表留空时一致）。匹配规则与「用量展示缩放」完全一致：协议 + host + 端口（缺省端口按 http→80 / https→443 归一）须完全一致，路径按**段前缀**匹配（配置 `/api` 命中 `/api` 与 `/api/x`，不命中 `/apiv2`；配置空路径覆盖该 origin 全部路径）；尾斜杠自动归一。多上游故障转移时**按每个候选上游逐个判定**：切换到命中列表的上游即收到该条目档位体，切换到未命中的上游则收到全局档位体。设置页「Effort 覆写」区块提供目标上游动态列表（添加 / 删除 / 失焦保存），非法 URL 本地拦截不提交。
- **每条目独立档位**：`baseUrls` 的列表项有两种形态，可在同一数组中混用——纯字符串（如 `"https://a.example.com"`）表示**该条目继承全局 `level`**；对象 `{ "url": ..., "level": ... }` 表示该上游使用自己的档位。上例中 `gateway.example.com/api` 收到 `max`，`a.example.com` 收到全局的 `high`，未命中的上游按全局 `level` 覆写。设置页每行提供档位下拉，「继承全局」即对应字符串形态。
- **每条目备注（`label`）**：对象条目可选带 `label` 字段（最多 80 字符），用于标注该 URL 对应的厂商 / 用途（如「火山方舟」「BigModel」）。备注**纯展示**，不参与匹配与转发，也不影响档位；设置页每行提供备注输入框，留空即不写入配置（该条退回纯字符串或只带档位的对象形态）。手改配置时 `label` 为空串、全空白、非字符串或超长仅丢弃该字段，URL 条目本身保留。
- **多条命中时更具体者胜出**：同一上游可能同时命中多条（如同时配置 `https://a.com` 与 `https://a.com/api`），此时**路径更长（更具体）的条目录生效**——上游 `https://a.com/api/x` 取 `/api` 条目的档位，`https://a.com/other` 取 `a.com` 条目的档位。同一 URL 只计一次（尾斜杠等归一后视为重复，保留先出现的条目）。
- **仅影响 Claude Code 请求**：非 CC 客户端、非 JSON body 一律原样透传。
- **重启生效**：配置在代理启动时读取一次，切换后需下次会话生效。
- **配置容错**：手改 `config.json` 时非法项（字符串不可解析或非 http/https；对象的 `url` 非法，或 `level` 非枚举）逐项丢弃；对象缺 `level` 或 `level` 非法时该条归一为字符串形态（即继承全局档位）；`label` 非法（非字符串 / 空 / 超 80 字符）只丢弃该字段，保留 URL 条目；若**全部**项均非法，列表退化为空 → 等效全量覆写，请留意。旧版 `["https://a.com"]` 纯字符串配置无需迁移，语义等同「全部继承全局档位」。

#### 用量展示缩放

```json
{
  "usageScale": {
    "enabled": true,
    "ratio": 0.5,
    "baseUrls": [
      "https://a.example.com",
      { "url": "https://gateway.example.com/api", "ratio": 0.25, "label": "主力网关" }
    ]
  }
}
```

Claude Code 按返回的 usage 计数计算 Ctx%（上下文占用百分比），并在约 82% 时触发 auto-compact。部分第三方网关的计数口径与 CC 预期不同，导致显示偏差或压缩时机不合预期。

开启后，代理按 `ratio` 缩放返回给 Claude Code 的 usage **input 类字段**（`input_tokens`、`cache_creation_input_tokens`、`cache_read_input_tokens` 及 `cache_creation.ephemeral_*`；向上取整），`output_tokens` 不缩放（避免影响输出长度计算）。要点：

- **默认关闭**：关闭时维持「上游是多少就是多少」的 1:1 透传，行为与原版完全一致。`ratio` 缺省为 `1.0`（等效不缩放），可省略。
- **比例可自定义**：有限数 (0, 10]，既可缩小（如 `0.5`，延后 auto-compact）也可放大（如 `2`，提前触发）。
- **定向缩放（`baseUrls`）**：默认 `[]`，此时开启即对**所有**上游缩放。配置非空列表后，命中列表项的上游按该条目比例缩放；**未命中任何条目的上游仍按全局 `ratio` 缩放**（与列表留空时一致）。匹配规则：协议 + host + 端口（缺省端口按 http→80 / https→443 归一）须完全一致，路径按**段前缀**匹配（配置 `/api` 命中 `/api` 与 `/api/x`，不命中 `/apiv2`；配置空路径覆盖该 origin 全部路径）；尾斜杠自动归一。多上游故障转移时按最终响应的上游判定。设置页「用量展示缩放」区块提供目标上游动态列表（添加 / 删除 / 失焦保存），非法 URL 本地拦截不提交。
- **每条目独立比例**：`baseUrls` 条目与 Effort 覆写完全对齐，支持混合形态并可在同一数组混用——纯字符串（如 `"https://a.example.com"`）表示**该条目继承全局 `ratio`**；对象 `{ "url": ..., "ratio": ... }` 表示该上游使用自己的比例。上例中 `gateway.example.com/api` 按 `0.25` 缩放，`a.example.com` 按全局 `0.5`，未命中的上游按全局 `ratio` 缩放。设置页每行提供比例输入框，「留空」即对应字符串形态（继承全局）。
- **每条目备注（`label`）**：与 Effort 覆写同口径，对象条目可选带 `label`（最多 80 字符）标注厂商 / 用途，纯展示不参与转发；设置页每行提供备注输入框，留空不写入配置。非法 / 超长的 `label` 仅丢弃该字段，URL 条目保留。
- **多条命中时更具体者胜出**：同一上游可能同时命中多条（如同时配置 `https://a.com` 与 `https://a.com/api`），此时**路径更长（更具体）的条目录生效**；同一 URL 只计一次（尾斜杠等归一后视为重复，保留先出现的条目）。
- **仅影响 CC 客户端可见值**：内部用量统计（`usage.json`）与设置页看板始终记录上游真实值；非 Claude Code 客户端、错误响应、非 message JSON 一律原样透传。
- **重启生效**：配置在代理启动时读取一次，切换开关后需下次会话生效。
- **配置容错**：手改 `config.json` 时 `baseUrls` 非法项（不可解析或非 http/https；对象的 `url` 非法，或 `ratio` 非有限数 / 不在 (0,10]）逐项丢弃；对象缺 `ratio` 或 `ratio` 非法时该条归一为字符串形态（即继承全局比例）；`label` 非法（非字符串 / 空 / 超 80 字符）只丢弃该字段，保留 URL 条目；若**全部**项均非法，列表退化为空 → 等效全量缩放，请留意。旧版 `["https://a.com"]` 纯字符串配置无需迁移，语义等同「全部继承全局比例」。

终端和浏览器只显示不含凭据的基础 URL：

```text
http://127.0.0.1:<port>/
```

每次加载页面都会获得一个 30 秒有效、仅可兑换一次的 Bootstrap nonce；页面通过同源请求兑换临时 API token，token 不进入 URL、终端输出或 Referer。未消费 nonce 最多保留 256 个，超限时淘汰最旧项。

完整防护链：

1. **Host 校验**：`Host` 头必须精确等于 `127.0.0.1:<port>`，否则 403。
2. **Origin 校验**：bootstrap 与 PATCH 要求 `Origin` 精确等于 `http://127.0.0.1:<port>`。
3. **一次性 nonce**：30s TTL、单次消费、容量 256。
4. **Token 校验**：`x-cc-proxy-token` 以 `timingSafeEqual` 常量时间比较；除
   `GET /` 与 `POST /api/bootstrap` 外，所有 `/api/*` 请求都必须携带该头。
5. **响应头**：CSP `default-src 'none'; style-src 'unsafe-inline'; script-src
   'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`，并附
   `referrer-policy: no-referrer`。

正文上限 320KB、读取超时 5s，`/api/*` 的非白名单路径一律 404。

设置 API 仅接受不超过 320KB（327680 字节）的 JSON 正文，并对正文读取使用 5 秒绝对超时。最后一个设置页关闭后，服务等待 2 秒自动退出；宽限期内刷新并重新建立租约会取消退出。浏览器在 30 秒内未连接时，服务也会自动退出。关闭阶段若连接未在 1 秒内结束，服务会销毁残留 socket 并释放端口。浏览器未自动打开时，可手动访问终端输出的本地 URL。配置文件缺失或损坏时自动回退默认值，不影响启动。

### Suggestion Mode 输入建议

Claude Code 会在主对话之外发送以 `[SUGGESTION MODE` 开头的输入建议请求（额外消耗 token）。本代理默认**拦截**这类请求并返回结构完整的空响应（流式/非流式自适应），主对话不受影响，`usage.json` 与 debug 日志零增量；非 Claude Code 客户端流量不受任何影响。

在 Web 设置页切换转发开关后会立即写盘；保存失败时页面恢复原状态并显示错误，设置服务保持可用。

开启后建议请求正常转发上游（Claude Code 会展示输入建议，但会产生额外计费）。配置持久化于 `~/.cc-proxy/config.json` 的 `forwardSuggestionMode` 字段：

```json
{
  "forwardSuggestionMode": {
    "enabled": false,
    "baseUrls": [
      "https://inherit.example.com",
      { "url": "https://cheap.example.com", "forward": true, "label": "便宜上游" },
      { "url": "https://costly.example.com", "forward": false }
    ]
  }
}
```

`baseUrls` 为定向列表（留空 = 全部按 `enabled`）：字符串条目继承全局开关；对象条目 `forward: true` 强制转发、`forward: false` 强制拦截，可对全局开关做反向覆盖。判定依据是本次请求**实际选中**的上游完整 base URL（含故障转移后的首个候选），多条命中时路径更长（更具体）的条目生效。旧版布尔字段（`"forwardSuggestionMode": true`）自动迁移为 `{ enabled: true, baseUrls: [] }`。

**切换后对下次启动的会话生效**（已运行的代理在启动时读取一次配置）。被拦截的建议请求不触达上游，也不占用熔断器的半开探测名额。

### 用量统计

代理自动从响应（SSE `message_start`/`message_delta` 或非流式 JSON）中提取 token
用量，按天累计持久化。存储为**双模式**：Node 内置 `node:sqlite` 可用时写
`~/.cc-proxy/usage.db`，否则回退 `~/.cc-proxy/usage.json`。下方为 JSON 模式的
文件结构：

```json
{
  "2026-10-07": {
    "requests": 42,
    "inputTokens": 123456,
    "outputTokens": 5678,
    "cacheReadTokens": 89012,
    "cacheCreationTokens": 1234,
    "byModel": {
      "claude-sonnet-5": { "requests": 40, "inputTokens": 120000, "outputTokens": 5400, "cacheReadTokens": 88000, "cacheCreationTokens": 1200 }
    }
  }
}
```

文件缺失或损坏时自动回退空统计，落盘失败不阻塞代理流量。`claude` 退出时会把本次会话的当日累计总结打印到 stderr（需 `CC_PROXY_LOG=1`）。

> 展示缩放（`usageScale`）只影响**返回给 Claude Code 的值**；内部统计与看板始终
> 记录上游真实值。非 Claude Code 客户端的请求不进入用量统计。

### 用量看板与告警

```bash
cc-proxy --setting
```

设置页展示用量看板（`GET /api/usage`）。接口固定返回**近 30 天**明细，页面提供**今日 / 七天 / 一个月**三个时间维度 Tab（默认「今日」，「一个月」即 30 天），切换只在前端切片重渲染、不重新请求。每个维度展示每日柱状图、区间汇总（总量 / 缓存命中率 / 估算费用）与按模型统计表。数据来自当前用量存储（SQLite 或 JSON 模式）的 `byModel` 按模型分组累计（模型缺失时归入 `unknown`）。

- **导出**：看板顶部提供 `导出 CSV` / `导出 JSON` 两个按钮，走 `GET /api/usage/export?format=csv|json` 触发浏览器下载。CSV 列为 `date,requests,inputTokens,outputTokens,cacheReadTokens,cacheCreationTokens,cost`，与看板 `days` 数组同源同值；费用不可估时该列输出空串，字段含逗号 / 引号 / 换行时按 RFC 4180 转义。`format` 非法或缺失返回 400，非 GET 返回 405。
- **存储模式**：看板标注代理当前落盘模式——Node 内置 `node:sqlite` 可用时写入 SQLite（WAL + `busy_timeout=5000`，`usage_daily` / `usage_by_model` / `usage_hourly` 三表），否则回退 JSON。首次启动会在转发任何请求前自动把既有 `usage.json` 导入 SQLite，成功后原文件重命名为 `usage.json.imported` 备份；导入失败则本次运行强制 JSON 模式，原文件保留。
- **缓存命中率**：`cacheRead / (cacheRead + cacheCreation + input)`，无请求时分母为 0，显示为 `n/a`。
- **费用估算**：内置 claude-opus-5 / claude-sonnet-5 / claude-haiku-4-5 默认价表（USD / 每百万 token），日期后缀变体（如 `claude-sonnet-5-2026xxxx`）按最长前缀匹配命中；未收录模型不显示费用。估算为保守口径：某日任一模型缺价即整日费用留空（区间汇总中任一日不可估则整区间留空），避免部分求和低估。
- **价表覆盖**：在 `~/.cc-proxy/config.json` 中配置 `models.<model>.pricing = { input, output, cacheRead, cacheCreation }` 即可覆盖内置价表（支持前缀键），精确键优先于前缀匹配。
- **当日用量告警（分级）**：配置 `alerts.dailyTokens`（正整数）或 `alerts.dailyCost`（费用预算，美元，> 0 有效）后触发。比值 = `max(今日 tokens / dailyTokens, 今日费用 / dailyCost)`，默认 `usageAlert.warnThreshold = 0.8`（预警）/ `limitThreshold = 1.0`（超限）。预警时看板显示黄点「今日用量预警 · 已用 N%」，超限时红点「今日用量已超限 · 已用 N%」；未配置（0）时不告警。
- **CLI 启动告警**：代理启动时若 `alerts.dailyTokens > 0` 且**当日累计 tokens 已超过该原始阈值**，在启动横幅前打印一条 WARNING（需 `CC_PROXY_LOG=1` 可见）。此检查不读取 `dailyCost` 与 `usageAlert` 分级阈值，与看板红点相互独立。

```json
{
  "alerts": { "dailyTokens": 5000000, "dailyCost": 20 },
  "usageAlert": { "warnThreshold": 0.8, "limitThreshold": 1.0 },
  "models": {
    "my-model-v2": { "pricing": { "input": 2, "output": 10, "cacheRead": 0.2, "cacheCreation": 2.5 } }
  }
}
```

### 上游状态

设置页「上游状态」面板展示各上游的健康统计（`GET /api/upstream-health`）：成功率（`(请求 - 失败) / 请求`，无请求时不显示）、TTFT p50 / p95、请求数与失败数，并在「最近切换」表中列出最近 20 条故障转移事件的时间、`from → to` 与原因。

熔断状态以徽标呈现：`open` 显示「熔断中（剩余 Ns）」，`half-open` 显示「半开探测」，`closed` 不显示（字段缺失或非法按 `closed` 容错）。

统计为**被动埋点**：只记录代理真实转发过的请求（含非 CC 客户端），绝不向上游发送探活请求；上游标识取配置的 `name`，缺省用 host。TTFT 样本仅保留最近 500 条，快照防抖 500ms 合并落盘到 `~/.cc-proxy/runtime/upstream-health.json`（写失败静默，不阻塞转发）。数据不可用时面板显示「上游状态不可用」。

### 使用日志

设置页顶部提供「设置」与「使用日志」两个标签。「使用日志」集中展示用量看板（近 30 天）、上游状态与使用日志表；使用日志替代原「最近请求」面板。

使用日志本地持久化，默认 `SQLite`（`~/.cc-proxy/usage-logs.db`，最多保留 500000 条，超限淘汰最旧）；环境不支持 `node:sqlite` 或打开失败时回退 JSON 文件 `~/.cc-proxy/usage-logs.json`（最多保留 200 条），页面标注当前存储模式与上限。写入失败静默，不阻塞代理转发；设置页以只读方式查询，与代理 WAL 读写互不阻塞。

表格字段为时间、状态码、上游名称（`name` 缺省为 host）、完整 Base URL、模型、TTFT 与标记（`💭` 思考文本化、`⇄` 故障转移）；点击行展开脱敏后的请求头与响应头摘要。覆盖所有实际转发的请求（含非 CC 客户端）；被拦截的 Suggestion Mode 请求不转发，不会出现在日志中。

「Base URL」下拉从已记录的完整 Base URL 去重生成，选择后按该值**精确匹配**筛选（归一化后比较，清空恢复全部），按页查看（每页 50 条，支持上一页 / 下一页）。日志接口 `GET /api/usage-logs?baseUrl=&page=&pageSize=` 参数非法返回 400。

日志**不含请求体与响应体**。头摘要在写入时脱敏：`authorization` / `x-api-key` / `anthropic-api-key` / `cookie` / `proxy-authorization` / `set-cookie` 的值超过 4 位时只保留末 4 位（`***xxxx`），4 位及以下（含空值）整体替换为 `***`；响应头只记录 `content-type` / `request-id` / `anthropic-version`，其余头不落盘。

### Debug 请求日志

```bash
CC_PROXY_DEBUG=1 cc-proxy
```

设置 `CC_PROXY_DEBUG=1` 后，每个请求的 method/url/status/耗时、请求体与 SSE 事件流逐条落盘到 `~/.cc-proxy/logs/`（每请求一个 `.log` 文件），用于排查第三方网关兼容性：

- header 只记录名称，值（authorization、api key 等）不落盘
- 请求体最多落盘前 512KB，超出部分截断；文件名格式 `<时间戳>-<序号>-<method><path>.log`
- 写失败静默丢弃，绝不影响代理流量
- 未设置时零开销、零文件

### 数据目录与运行时文件

全部状态位于 `~/.cc-proxy/`：

| 路径 | 内容 | 说明 |
|---|---|---|
| `config.json` | 持久化配置 | 缺失/损坏回退默认值；写入为同目录 tmp + rename 原子替换并保留原权限（新建 0600） |
| `usage.db` / `usage.json` | 用量统计 | `node:sqlite` 可用时为 `.db`，否则为 `.json` |
| `usage.json.imported` | 历史导入备份 | 首次导入 SQLite 成功后原文件改名备份，仅导入场景存在 |
| `captured-system-prompt.json` | 捕获的 CC 默认系统提示词 | 始终记录覆写前的原始值；删除后由后续代理会话重新捕获（同一会话内不回溯重建） |
| `runtime/upstream-health.json` | 上游健康 / 熔断 / 切换事件快照 | 可整目录删除，代理会重建 |
| `usage-logs.db` / `usage-logs.json` | 使用日志 | `SQLite` 优先（最多 500000 条），不可用时回退 JSON（最多 200 条） |
| `logs/` | `CC_PROXY_DEBUG=1` 的请求级日志 | 可随时删除 |

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | 主上游；代理启动时读取并保存，spawn claude 时替换为本地地址 |
| `CC_PROXY_OPENAI_KEY_*` | 未设置 | 每个 OpenAI 目标使用独立的环境变量；后缀仅允许大写字母、数字、下划线 |
| `CLAUDE_PROXY_BIN` | `claude` | 被 spawn 的 Claude Code 可执行名，可用于指向特定安装 |
| `CC_PROXY_LOG` | 未设置（静默） | `=1` 时恢复 stderr 日志，并在 claude 退出时打印用量与延迟汇总 |
| `CC_PROXY_DEBUG` | 未设置 | `=1` 时把每请求详情与 SSE 事件落盘到 `~/.cc-proxy/logs/` |
| `CC_PROXY_CONFIG_DIR` | `~/.cc-proxy` | 仅旧终端设置菜单（`bin/settings-cli.js`）使用；主代理与 Web 设置页不读取 |

## 开发

```bash
npm test                                            # 全量测试（node:test）
node --test "test/thinking-text.test.mjs"           # 运行单个测试文件
node --test --test-name-pattern="历史剥离" test/thinking-text.test.mjs  # 按名称过滤
```

> 已知环境问题：Node 25.x 下 `npm test` 可能以 `--test-concurrency=0` 挂起；
> 此时改用 `node --test --test-timeout=15000 "test/"*.test.mjs`。

## 目录结构

| 路径 | 说明 |
|---|---|
| `bin/claude-proxy.js` | CLI 入口：--version / --setting / 起代理 → 注入 env → spawn claude；退出汇总与运行时快照 flush |
| `bin/settings-web.js` | `--setting` 本地 Web 页面、受保护 API（设置读写 / 用量 / 上游状态 / 使用日志 / 导出）与浏览器启动 |
| `bin/settings-page.js` | 设置页 HTML：模板 + 内联脚本 + 样式，bootstrap nonce 注入 |
| `bin/settings-page-targetlist.js` | 定向目标上游列表工厂（usageScale / effortOverride / forwardSuggestionMode 共用，含每行档位、比例、转发策略下拉与备注输入） |
| `bin/settings-page-usage.js` | 用量看板脚本片段（Tab 切换、导出、告警红点、存储模式徽标） |
| `bin/settings-page-health.js` | 上游状态看板脚本片段（成功率 / TTFT / 熔断徽标 / 故障转移列表） |
| `bin/settings-page-recent-requests.js` | 使用日志表脚本片段（Base URL 筛选、分页、含脱敏头详情展开） |
| `bin/settings-session.js` | 设置页 SSE 租约、定时器、socket 跟踪与关闭流程 |
| `bin/settings-cli.js` | 旧终端设置菜单实现（当前 CLI 不再调用） |
| `install.sh` / `uninstall.sh` | 一键安装 / 卸载脚本（`npm link` / `npm unlink -g`，保留 `~/.cc-proxy` 数据） |
| `src/thinking-text.js` | 渲染核心：格式化、流式改写、历史剥离、UA 门控 |
| `src/proxy.js` | HTTP 代理与响应改写（SSE / 非流式 JSON）、Suggestion Mode 拦截、usage/debug 挂接 |
| `src/upstream.js` | 上游地址解析、重试与故障转移转发（含 `FAILOVER_STATUS` 导出） |
| `src/upstream-breaker.js` | 上游熔断器（连续失败≥3 → open → 30s 冷却 → half-open 探测恢复），供选路过滤与设置页徽标 |
| `src/upstream-health.js` | 上游健康统计（滚动成功率 / TTFT 样本 / 故障转移事件）→ `runtime/upstream-health.json` |
| `src/base-url-match.js` | 定向匹配原语（base URL 规范化、段前缀命中、三态解析；三特性共用） |
| `src/request-log.js` | 使用日志本地持久化（SQLite 最多 500000 条、JSON 回退 200 条；头脱敏、不含 body；Base URL 筛选与分页） |
| `src/settings.js` | 配置读写（`~/.cc-proxy/config.json`），缺失/损坏回退默认值 |
| `src/suggestion-mode.js` | 建议请求识别与空响应构建（流式/非流式） |
| `src/system-prompt.js` | 系统提示词捕获与覆写（string / blocks 双形态） |
| `src/usage.js` | 用量提取与按天持久化（JSON 模式），含 byModel 按模型分组 |
| `src/usage-scale.js` | 客户端可见 usage 缩放（usageScale 配置；output 不缩放，内部统计真实值） |
| `src/usage-store.js` | 用量存储抽象层（`node:sqlite` 探测优先，失败回退 JSON；启动时导入既有 `usage.json`） |
| `src/pricing.js` | 模型定价与费用估算（内置价表 + config 覆盖 + 前缀匹配）、缓存命中率 |
| `src/latency.js` | 会话级延迟统计（TTFT / 总耗时 p50/p95、最慢 Top5；仅内存不落盘） |
| `src/debug-log.js` | 请求级 debug 日志（`CC_PROXY_DEBUG=1`） |
| `src/logger.js` | 代理内部静默日志（`CC_PROXY_LOG=1` 恢复 stderr 输出） |
| `test/*.test.mjs` | 单元与端到端测试（node:test） |
| `docs/` | 截图与博客等文档 |
| `openspec/` | 规范驱动开发：`project.md`、已归档需求（`specs/`）与提案（`changes/`） |
