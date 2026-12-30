# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm test                                          # 全量测试（node:test）
node --test "test/thinking-text.test.mjs"         # 运行单个测试文件
node --test --test-name-pattern="历史剥离" test/thinking-text.test.mjs  # 按名称过滤
node bin/claude-proxy.js                          # 不经 npm link 直接运行 CLI
./install.sh                                      # npm link 注册全局 cc-proxy / claude-proxy 并验证
```

环境要求 Node.js ≥ 18（ESM，零运行时依赖，仅用 `node:http`/`node:https`/`child_process` 等）。无 lint / build 步骤。

已知环境问题：Node 25.x 下 `npm test` 会以 `--test-concurrency=0` 挂起；此时改用 `node --test --test-timeout=15000 "test/"*.test.mjs`。

全量 463 用例约 45s，单文件测试秒级——迭代时优先单文件。关键环境变量：`CC_PROXY_LOG=1`（stderr 日志 + 退出汇总）、`CC_PROXY_DEBUG=1`（请求落盘 `~/.cc-proxy/logs/`）、`CLAUDE_PROXY_BIN`（spawn 的可执行名，默认 `claude`）、`CC_PROXY_CONFIG_DIR`（仅旧终端菜单 `bin/settings-cli.js` 读取，主代理与 Web 设置页不读）。

## Architecture

cc-proxy 是 Claude Code 的本地透明代理（Anthropic Messages API in → 上游转发 out），核心链路：

```
bin/claude-proxy.js   CLI 入口：--version / --setting / 起代理 → 注入 env → spawn claude
        │
src/proxy.js          HTTP 代理核心：请求/响应改写、SSE 事件级处理
  ├─ src/upstream.js          上游地址解析（ANTHROPIC_BASE_URL 或官方 API）与转发
  ├─ src/base-url-match.js    定向匹配原语：normalizeBaseUrl 规范化 + origin 相等且路径段前缀命中；
  │                            条目形态 buildBaseUrlTargetEntries / resolveBaseUrlTargetValue 供
  │                            usageScale / effortOverride / forwardSuggestionMode 三特性共用（规范串
  │                            去重保留首项、路径长度降序即最长前缀优先）；Set 形态
  │                            buildBaseUrlTargetSet / isBaseUrlTargetHit 无生产调用方，仅测试引用
  ├─ src/upstream-breaker.js  上游熔断器（连续失败≥3 → open 跳过 → 30s 冷却 half-open 探测恢复）
  ├─ src/upstream-health.js   上游健康统计（滚动窗口成功率）→ ~/.cc-proxy/runtime/upstream-health.json
  ├─ src/thinking-text.js     thinking→text 流式改写（核心特性）+ 历史剥离；流式 dim+斜体 文本预览，块结束同 index 回写原生 thinking 块
  ├─ src/suggestion-mode.js   [SUGGESTION MODE 请求识别与空响应拦截
  ├─ src/system-prompt.js     system 字段捕获（落盘 captured-system-prompt.json）与覆写（string/blocks 双形态）
  ├─ src/usage.js             token 用量提取 → ~/.cc-proxy/usage.json（按天）
  ├─ src/usage-scale.js       客户端可见 usage 缩放（usageScale 配置；output 不缩放，内部统计真实值；baseUrls 定向匹配）
  ├─ src/usage-store.js       用量存储抽象层（JSON / SQLite 双模式探测 + 历史导入）
  ├─ src/pricing.js           模型单价解析（config 覆盖内置价表，精确→前缀）
  ├─ src/latency.js           会话级延迟统计（TTFT 采样，退出时汇总）
  ├─ src/request-log.js       使用日志本地持久化（SQLite 最多 50 万条，JSON 回退 200 条）→ ~/.cc-proxy/usage-logs.db|usage-logs.json
  ├─ src/debug-log.js         CC_PROXY_DEBUG=1 请求级日志 → ~/.cc-proxy/logs/
  └─ src/logger.js            静默日志（见下方关键约束）
bin/settings-web.js   cc-proxy --setting：本地 Web 设置页 + 受保护 API
  ├─ bin/settings-page.js     设置页 HTML（模板 + 内联脚本，bootstrap nonce 注入）
  ├─ bin/settings-page-targetlist.js     定向目标上游列表工厂（usageScale / effortOverride /
  │                                        forwardSuggestionMode 共用；按列表描述渲染行内
  │                                        比例 / 档位 / 转发策略下拉与备注输入）
  ├─ bin/settings-page-{usage,health,recent-requests}.js  「使用日志」标签页看板脚本片段（由 settings-page.js 内联）
  ├─ bin/settings-cli.js      旧终端设置菜单（CLI 已不调用，仅测试引用）
  └─ bin/settings-session.js  SSE 租约生命周期（页面全关 2s 后退出等）
src/settings.js       ~/.cc-proxy/config.json 读写（缺失/损坏回退默认值；effortOverride.baseUrls 走
                      cleanEffortTargets，usageScale.baseUrls 走 cleanScaleTargets，
                      forwardSuggestionMode.baseUrls 走 cleanSuggestionTargets，均为混合形态校验 +
                      规范串去重）
```

数据流（仅 UA 匹配 `claude-cli`/`claude-code`）：SSE 流中每个 thinking 块边到达边改写为 dim+斜体 文本增量（header `💭 Thinking` + 逐行 dim+斜体 文本 + 时长行 `💭 Thought for Xs`），块结束时在同一 index **回写为原生 thinking 块**（`content_block_start(thinking)` → 完整 `thinking_delta` + `signature_delta` → 原 `content_block_stop`），CC 据此清空底部流式预览并落地为默认折叠的 `Thought for Xs`。请求侧转发前剥离历史消息中已渲染的思考文本，并丢弃无有效 `signature` 的 thinking 块（防第三方网关回传触发签名校验错误）。非 CC 客户端、非 SSE、非 message JSON、错误响应一律原样透传；其中非 CC UA 也不计入 usage 与会话延迟（仍进上游健康与使用日志）。

多上游选路（`upstream.js` + `upstream-health.js` + `upstream-breaker.js` 协同）：候选 = 主上游 + `config.upstreams`；同上游仅对 502/503/529 重试（1s/2s/4s），429/500 立即切换；健康样本 ≥3 才按「成功率降序、TTFT p50 升序」重排，样本不足保持配置序；全部熔断时忽略熔断按原序尝试（熔断非最终否决）。

跨模块契约（改 `proxy.js` / `upstream.js` / `thinking-text.js` 前必读）：

- **targets 条目**（`proxy.js` → `forwardRequestWithRetry`）：`{ target, headers?, name?, base?, body? }` 有序数组。`body` 是该上游专属请求体——Effort 定向覆写按命中档位惰性序列化并记忆化（同档位只序列化一次；赋值 → 序列化 → 入缓存必须连续，多档位共用同一 parsed 对象），缺省回退原始 body。`base` 是规范化完整 base（不含请求 path），failover 后定向特性据 `onFailover` 的目标条目重新判定。
- **定向三态**：`resolveBaseUrlTargetValue` 返回 `undefined`（未命中）/ `null`（命中但条目未指定值）/ 值，三者必须可区分；列表为空或全非法 → 条目表为 `null` = 全局生效。配置写入侧与代理侧的 URL 必须同经 `normalizeBaseUrl`，否则永不命中。
- **选路两步**：`orderTargets` 只排序、无副作用（供 Suggestion Mode 拦截判定「首个上游」）；`finalizeTargets` 承担 half-open `probe()` 副作用。probe 被并发占用时实际服务上游可能后移，拦截判定与定向缩放均须按真实上游复核。
- **记账口径**：上游响应头到达即记健康成功样本；仅 `FAILOVER_STATUS`（429/500/502/503/529）对熔断器记败；同一请求同一上游只记一次失败；连接级失败补计分母。

`DEFAULT_CONFIG`（`src/settings.js`）中最易踩的默认值：`effortOverride` **默认开启且为 high**（不改配置也会改写请求体 `effort` 与 `output_config.effort`）；`thinkingAsText` 默认 true、`forwardSuggestionMode` 默认 false（拦截建议请求回空响应）；`usageScale` / `systemPromptOverride` / `alerts` 默认关闭。三特性各自的 `baseUrls` 定向列表语义同构，空 = 全局生效。`thinkingWindow` 是滚动窗口方案的遗留字段：仍读写与校验，但代理管道不消费。

## Critical invariants

- **thinking→text 渲染格式派生自 agy-cc-proxy `src/cloudcode/thinking-text-streamer.js`，改动前先对照**：header `\x1b[2;3m💭 Thinking\x1b[0m`，其后每行**换行前置** `\n\x1b[2;3m<line>\x1b[0m`（dim+斜体；无 `> ` 前缀——会让 CC 渲染出左侧引用竖线），空行跳过；时长行之后**必须**跟一个 `\n`（否则 CC recap 把它与正文拼成同一行）。当前 dim+斜体、旧纯 dim `\x1b[2m`、旧 `> ` blockquote、legacy marker 四种历史格式的剥离正则都要保留在 `stripThinkingTextHistory`，否则旧会话历史无法剥离。永远不输出 ANSI 光标控制码（滚动窗口方案因与 Claude Code Ink 渲染器不兼容已废弃）。
- **块结束后的原生 thinking 回写不可省略**：同 index 的 `content_block_start(thinking)` → `thinking_delta`（+`signature_delta`）→ `content_block_stop` 依赖 CC 流式状态机行为。`ping` 事件透传但绝不能重置块跟踪状态（否则 signature_delta / stop 成为孤儿事件，表现为「请求成功但收不到回复」）。
- **不参与 thinking 转换的流量必须原样透传**：非 message JSON、错误响应、非 SSE、非 CC UA；仅在确实改写 body 时重序列化，并删 `transfer-encoding`、重算 `content-length`（SSE 路径删 `content-length`）。
- **usage 双轨**：`usageScale` 只作用于写向客户端的值；本地统计、健康、延迟、计费一律用缩放前真实值。
- **每请求热路径的任何失败必须静默降级**（回退原样透传），绝不中断或阻塞代理流量；未启用的特性不得引入额外解析或 IO。
- **代理内部日志默认静默**（`src/logger.js`）。任何 stdout/stderr 输出都会经 stdio 继承泄漏进 Claude Code 的 Ink UI。调试用 `CC_PROXY_LOG=1`（stderr）与 `CC_PROXY_DEBUG=1`（请求日志落盘）。
- 设置页安全链：Host 校验 → Origin 校验 → 一次性 bootstrap nonce（30s/256 容量）→ token；仅监听 127.0.0.1。改动认证链时须保持 token 不进 URL/终端输出。
- 配置写入使用同目录临时文件 + rename 原子替换，新文件 mode 0600、更新保留原 mode。
- `~/.cc-proxy/` 状态全景：`config.json`、`usage.db|usage.json`（`node:sqlite` 探测优先，失败回退 JSON，首次自动导入历史 usage.json）、`usage-logs.db|usage-logs.json`（使用日志，SQLite 最多 50 万条 / JSON 回退 200 条，头脱敏、不含 body）、`captured-system-prompt.json`、`runtime/`（upstream-health.json，mode 0600，**可整目录删除**）、`logs/`（可删）。

## OpenSpec

本项目启用 OpenSpec 规范驱动开发（`openspec/`）：`openspec/project.md` 为项目上下文，`openspec/specs/` 为已归档需求事实源（cc-proxy-settings、claude-thinking-text 等 capability），行为级变更应先建 `openspec/changes/<name>/` 提案。用户级 OpenSpec 强制流程（触发评估、AskUserQuestion 门控、sub-agent CR）定义在 `~/.claude/rules/00-openspec-gate.md`，优先于技能默认流程。
