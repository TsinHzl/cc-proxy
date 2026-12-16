import http from 'node:http';
import { createOpenaiRouter } from './openai-routing.js';
import { encodeRequest, decodeMessage, normalizeUsage } from './openai-messages.js';
import { openaiEvents } from './openai-stream.js';
import { forwardRequestWithRetry, resolveUpstream, FAILOVER_STATUS } from './upstream.js';
import { logger } from './logger.js';
import {
    isClaudeCodeUserAgent,
    formatThinkingAsText,
    transformThinkingAsTextEvents,
    stripThinkingTextHistory
} from './thinking-text.js';
import { extractUsage, extractUsageFromResponseEvents, createUsageTracker } from './usage.js';
import {
    scaleUsageInEvent,
    scaleUsageInMessageJson
} from './usage-scale.js';
import {
    normalizeBaseUrl,
    buildBaseUrlTargetEntries,
    resolveBaseUrlTargetValue
} from './base-url-match.js';
import { createDebugLog } from './debug-log.js';
import { isSuggestionModeRequest, buildSuggestionResponse, SUGGESTION_MARKER } from './suggestion-mode.js';
import { buildOverriddenSystem } from './system-prompt.js';
import { createLatencyTracker } from './latency.js';
import { createUpstreamBreaker } from './upstream-breaker.js';

function parseEvent(raw) {
    const lines = raw.split('\n');
    const dataLines = [];
    for (const line of lines) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return null;
    try {
        return JSON.parse(dataLines.join('\n'));
    } catch {
        return null;
    }
}

function serializeEvent(data) {
    return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Suggestion Mode 拦截响应：按请求 stream 意图分流写 SSE 五事件或完整 JSON，
// 写完即 return（调用方不再走转发链路）。
function handleSuggestionIntercept(res, suggestionPayload) {
    const wantsStream = suggestionPayload.stream === true;
    const { body: suggestionBody, events: suggestionEvents } = buildSuggestionResponse(wantsStream);
    const headers = wantsStream
        ? { 'content-type': 'text/event-stream' }
        : { 'content-type': 'application/json' };
    res.writeHead(200, headers);
    if (wantsStream) {
        for (const event of suggestionEvents) res.write(serializeEvent(event));
    }
    res.end(suggestionBody);
}

// Writes one SSE event, waiting for the socket to drain when the client is
// slower than the upstream (a resolved promise on close, so a disconnected
// client cannot wedge the loop).
function writeEvent(res, data) {
    if (res.write(serializeEvent(data))) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
        };
        res.once('drain', done);
        res.once('close', done);
    });
}

// 流式路径：从 collected 的 message_start 事件取 model（usage 按模型分组用）。
function extractModelFromResponseEvents(events) {
    for (const event of events) {
        const model = event?.type === 'message_start' ? event.message?.model : null;
        if (typeof model === 'string' && model) return model;
    }
    return null;
}

// Non-streaming JSON responses: convert thinking content blocks to rendered
// dim-blockquote text blocks (signatures stripped), CC UA only. Returns
// thinkingRewritten so request-log recording can flag thinking conversion.
// usageScaleRatio 非空时对 message JSON 的 usage 应用客户端展示缩放
//（error 等非 message 类型不触碰）；usage 提取始终用缩放前对象。
function transformNonStreamingResponse(body, thinkingAsText, usageScaleRatio) {
    let parsed;
    try {
        parsed = JSON.parse(body.toString('utf8'));
    } catch {
        return { body, usage: null, model: null, thinkingRewritten: false };
    }
    const model = typeof parsed?.model === 'string' && parsed.model ? parsed.model : null;
    const usage = extractUsage(parsed?.usage);
    if (!thinkingAsText) {
        const out = usageScaleRatio === null
            ? parsed
            : scaleUsageInMessageJson(parsed, usageScaleRatio);
        return {
            body: out === parsed ? body : Buffer.from(JSON.stringify(out), 'utf8'),
            usage, model, thinkingRewritten: false
        };
    }
    if (parsed?.type !== 'message' || !Array.isArray(parsed.content)) {
        const out = usageScaleRatio === null
            ? parsed
            : scaleUsageInMessageJson(parsed, usageScaleRatio);
        return {
            body: out === parsed ? body : Buffer.from(JSON.stringify(out), 'utf8'),
            usage, model, thinkingRewritten: false
        };
    }

    let changed = false;
    const content = parsed.content.flatMap((block) => {
        if (block?.type !== 'thinking' || typeof block.thinking !== 'string') return [block];
        changed = true;
        const text = formatThinkingAsText(block.thinking);
        return [{ type: 'text', text }];
    });
    if (changed) parsed.content = content;
    // 有 thinking 改写或 usage 缩放时重序列化；两者皆无则保留原始字节
    //（避免多余重序列化改变转义/空白）。
    const scaled = usageScaleRatio === null
        ? parsed
        : scaleUsageInMessageJson(parsed, usageScaleRatio);
    if (!changed && scaled === parsed) {
        return { body, usage, model, thinkingRewritten: false };
    }
    return {
        body: Buffer.from(JSON.stringify(scaled), 'utf8'),
        usage,
        model,
        thinkingRewritten: changed
    };
}

// Bridges upstream SSE bytes into a parsed-event async iterator with
// cross-chunk buffering (events are delimited by a blank line).
function createEventIterator(upstreamRes) {
    let buffer = '';
    const queue = [];
    let done = false;
    let notify = null;

    upstreamRes.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let sepIndex;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
            queue.push(buffer.slice(0, sepIndex));
            buffer = buffer.slice(sepIndex + 2);
        }
        if (notify) { const n = notify; notify = null; n(); }
    });
    const finish = () => { done = true; if (notify) { const n = notify; notify = null; n(); } };
    upstreamRes.on('end', finish);
    upstreamRes.on('error', finish);

    return {
        async next() {
            for (;;) {
                while (!queue.length && !done) {
                    await new Promise((resolve) => { notify = resolve; });
                }
                if (!queue.length) return { done: true };
                const event = parseEvent(queue.shift());
                // Unparsable or non-object payloads are dropped rather than
                // handed downstream: serializeEvent would throw on them and
                // kill the rest of the stream.
                if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
                    logger.warn('[cc-proxy] skipping unparsable SSE event');
                    continue;
                }
                return { value: event, done: false };
            }
        },
        [Symbol.asyncIterator]() { return this; }
    };
}

function adapterError(res, status, message) {
    if (res.destroyed || res.writableEnded) return;
    const type = status === 400 ? 'invalid_request_error' : status === 401 ? 'authentication_error'
        : status === 429 ? 'rate_limit_error' : 'api_error';
    const error = { type: 'error', error: { type, message } };
    if (res.headersSent) return res.end(serializeEvent(error));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(error));
}

function adaptTarget(route, entry, source) {
    const target = route(entry, source?.model);
    if (!target?.adapter) return target;
    try {
        const body = Buffer.from(JSON.stringify(encodeRequest(source, target.adapter)));
        return { ...target, body };
    } catch {
        // 不可表示的内容只能尝试其他合格目标，绝不换回客户端原始请求。
        return null;
    }
}

// 非流式 OpenAI 响应体上限（与流式 MAX_FRAME 对齐），防止超大 JSON 持续占满内存。
const MAX_OPENAI_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;

async function replyOpenai(upstream, res, adapter, source, ratio) {
    const state = { ...adapter };
    const cancel = () => upstream.destroy();
    res.once('close', cancel);
    try {
        const status = upstream.statusCode;
        if (status < 200 || status >= 300) {
            upstream.destroy();
            adapterError(res, status >= 400 ? status : 502, `OpenAI upstream HTTP ${status}`);
            return null;
        }
        const sse = upstream.headers['content-type']?.includes('text/event-stream') ?? false;
        if (sse !== (source.stream === true)) throw new Error('Stream mismatch');
        if (sse) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const events = openaiEvents(upstream, state, source.model);
            for await (const event of events) {
                if (res.destroyed) throw new Error('Client disconnected');
                await writeEvent(res, ratio === null ? event : scaleUsageInEvent(event, ratio));
            }
            res.end();
        } else {
            const chunks = [];
            let size = 0;
            for await (const chunk of upstream) {
                size += chunk.length;
                if (size > MAX_OPENAI_JSON_RESPONSE_BYTES) throw new Error('Large OpenAI response');
                chunks.push(chunk);
            }
            const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const msg = decodeMessage(raw, adapter.protocol, source.model);
            state.actualUsage = normalizeUsage(raw.usage);
            state.model = raw.model || state.model;
            const out = JSON.stringify(ratio === null ? msg : scaleUsageInMessageJson(msg, ratio));
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
            res.end(out);
        }
        return { model: state.model, usage: extractUsage(state.actualUsage) };
    } finally {
        res.off('close', cancel);
        if (!upstream.complete) upstream.destroy();
    }
}

export function createProxyServer({
    baseUrlEnv,
    openaiAdapter,
    usageTracker,
    latencyTracker = createLatencyTracker(),
    debugLog,
    forwardSuggestionMode = false,
    thinkingAsText = true,
    effortOverride = null,
    systemPromptOverride = null,
    systemPromptCapture = null,
    usageScale = null,
    upstreamHealth = null,
    failoverUpstreams = [],
    requestLog = null,
    upstreamBreaker = null
} = {}) {
    const routeOpenai = createOpenaiRouter(openaiAdapter);
    // 备用上游启动时解析一次并固定（不热加载）：baseUrl 复用主上游的
    // resolveUpstream 语义取 base 路径前缀，请求侧再拼接实际 path；
    // headers/name 逐项透传给转发层。
    const failoverBases = (Array.isArray(failoverUpstreams) ? failoverUpstreams : [])
        .map((item) => {
            try {
                const base = resolveUpstream('', item.baseUrl);
                return {
                    address: { protocol: base.protocol, host: base.host, port: base.port },
                    basePath: base.path,
                    // 规范化完整 base（与匹配侧同源，统一尾斜杠/缺省端口归一）；
                    // 非 http(s) 协议时 normalize 返回 null，回退手工拼接保持
                    // 既有转发行为（该上游永不命中定向列表）。字段名 base 为
                    // usageScale / effortOverride / forwardSuggestionMode 定向特性的共用判定输入。
                    base: normalizeBaseUrl(item.baseUrl)
                        ?? `${base.protocol}//${base.host}:${base.port}${base.path}`,
                    headers: item.headers,
                    name: item.name
                };
            } catch {
                // 非法 baseUrl（配置写入侧已过滤，此处兜底）跳过该项，不让
                // 单条坏配置阻塞代理启动。
                logger.warn(`[cc-proxy] skipping failover upstream with invalid baseUrl`);
                return null;
            }
        })
        .filter(Boolean);

    const usage = usageTracker ?? null;
    // 用量展示缩放：仅 enabled=true 时启用（null / enabled=false / ratio=1 均
    // 为恒等映射，proxy 路径零行为变化）。仅作用于客户端可见响应，内部
    // usage 统计始终用缩放前的原始事件。
    const usageScaleRatio = (usageScale && typeof usageScale === 'object'
        && usageScale.enabled === true
        && typeof usageScale.ratio === 'number' && Number.isFinite(usageScale.ratio)
        && usageScale.ratio > 0 && usageScale.ratio <= 10)
        ? usageScale.ratio
        : null;
    // 主上游完整 base（协议//host:端口/basePath）：与 normalizeBaseUrl
    // 输出同构，供定向缩放判定与实际命中上游比对。resolveUpstream 已完成
    // 尾斜杠与缺省端口归一。
    const primaryBase = (() => {
        // 与匹配侧共用同一规范化函数，保证配置项与实际 base 的可比性。
        const normalized = normalizeBaseUrl(baseUrlEnv);
        if (normalized !== null) return normalized;
        // 未设置（走默认官方 API）或非 http(s) 协议：回退 resolveUpstream
        // 结果（协议异常时定向匹配永不命中，不影响既有转发行为）。
        const base = resolveUpstream('', baseUrlEnv);
        return `${base.protocol}//${base.host}:${base.port}${base.path}`;
    })();
    // 定向缩放目标条目：null 表示未配置 / 全部非法（等效空列表 → 全量缩放）。
    // 关闭态（ratio null）无需构造，保持零开销。条目形态与 effortOverride
    // 共用 buildBaseUrlTargetEntries，每条目 value 为该上游独立比例
    //（null = 未指定）。未命中条目同样回退全局 usageScaleRatio。全局 ratio
    // 只做兜底、不作启用门——enabled 非 true 即不构造。
    const scaleTargetEntries = usageScale === null
        || typeof usageScale !== 'object'
        || usageScale.enabled !== true
        ? null
        : buildBaseUrlTargetEntries((usageScale.baseUrls ?? []).map((entry) => ({
            url: typeof entry === 'string' ? entry : entry.url,
            value: typeof entry === 'string' ? null : entry.ratio ?? null
        })));
    // Effort 覆写定向条目：enabled 非 true 时不构造（保持 null），请求侧
    // 不做任何覆写，走单体路径零行为变化。null 表示未配置 / 全部非法
    // （等效空列表 → 全量覆写）。条目自带档位（value），null 表示该条目
    // 未指定档位 → 回退全局 effortOverride.level。
    const effortTargets = effortOverride?.enabled === true
        ? buildBaseUrlTargetEntries((effortOverride.baseUrls ?? []).map((entry) => ({
            url: typeof entry === 'string' ? entry : entry.url,
            value: typeof entry === 'string' ? null : entry.level ?? null
        })))
        : null;
    const omitTopLevelTargets = effortOverride?.enabled === true
        && Array.isArray(effortOverride.omitTopLevelBaseUrls)
        ? buildBaseUrlTargetEntries(effortOverride.omitTopLevelBaseUrls.map((url) => ({ url, value: true })))
        : null;
    // Suggestion Mode 转发策略：兼容旧式布尔入参（true → 全量放行）。与
    // effortOverride / usageScale 不同，定向列表不是全局开关的从属——全局拦截时
    // 列表仍可对特定上游强制转发，故无论 enabled 真假都要构造条目。
    const suggestionPolicy = typeof forwardSuggestionMode === 'boolean'
        ? { enabled: forwardSuggestionMode, baseUrls: [] }
        : (forwardSuggestionMode && typeof forwardSuggestionMode === 'object'
            ? forwardSuggestionMode
            : { enabled: false, baseUrls: [] });
    const suggestionEnabled = suggestionPolicy.enabled === true;
    // 条目 value 语义：null = 继承全局开关；true / false = 强制转发 / 强制拦截。
    // 列表为空 / 全部非法 → null（等效「全部按全局开关」）。
    const suggestionTargets = buildBaseUrlTargetEntries(
        (suggestionPolicy.baseUrls ?? []).map((entry) => ({
            url: typeof entry === 'string' ? entry : entry.url,
            value: typeof entry === 'string'
                ? null
                : (typeof entry.forward === 'boolean' ? entry.forward : null)
        }))
    );
    // 三态解析：未配置列表 / 未命中 / 命中但未指定 → 全局开关；命中且有值 → 该值。
    const resolveSuggestionForward = (normalizedBase) => {
        if (suggestionTargets === null) return suggestionEnabled;
        const resolved = resolveBaseUrlTargetValue(normalizedBase, suggestionTargets);
        if (resolved === undefined || resolved === null) return suggestionEnabled;
        return resolved;
    };
    // 熔断器：未注入时创建默认实例（3 连败 / 30s 冷却）；无备用上游时不创建，
    // 选路层零开销（单上游无熔断意义，保持透传路径最简）。
    const breaker = upstreamBreaker ?? (failoverBases.length ? createUpstreamBreaker() : null);
    // 关闭态 debug-log 的方法为 null，归一为可调用的空实现，调用点无需判空。
    const rawDbg = debugLog ?? createDebugLog(); // 默认关闭：零开销空实现
    const dbg = {
        requestStart: rawDbg.requestStart ?? (() => null),
        recordEvent: rawDbg.recordEvent ?? (() => {}),
        requestEnd: rawDbg.requestEnd ?? (() => {})
    };
    // 健康分排序（design D6）：成功率降序为主键；成功率持平（差 <0.01）比
    // TTFT p50 升序；双方均无 TTFT 样本时保持配置原序（稳定排序）。样本不足
    // （requests < 3 或 requests === 0）的上游视为最差、不参与排序优化，按
    // 原序兜底——避免少量样本误导选路。成功率为 1 - failures / requests。
    const MIN_RANKING_SAMPLES = 3;
    const SUCCESS_RATE_EPSILON = 0.01;
    const rankBackups = (entries, healthById) => {
        const labelOf = (e) => e.name || e.target.host;
        const eligible = (e) => {
            const h = healthById.get(labelOf(e));
            return h && h.requests >= MIN_RANKING_SAMPLES;
        };
        const scored = entries.filter(eligible).map((e) => {
            const h = healthById.get(labelOf(e));
            return { e, successRate: h.requests ? 1 - h.failures / h.requests : 0, ttftP50: h.ttftP50 };
        });
        scored.sort((a, b) => {
            if (Math.abs(a.successRate - b.successRate) >= SUCCESS_RATE_EPSILON) {
                return b.successRate - a.successRate;
            }
            if (a.ttftP50 !== null && b.ttftP50 !== null && a.ttftP50 !== b.ttftP50) {
                return a.ttftP50 - b.ttftP50;
            }
            return 0; // 均无 TTFT 样本或持平：保持原序（Array.sort 稳定）
        });
        const ranked = scored.map((s) => s.e);
        const rest = entries.filter((e) => !eligible(e));
        return [...ranked, ...rest];
    };

    // 每请求选路（design D2/D5）：构造 targets 前经 breaker 过滤与健康分排序。
    // - 主上游非 open：targets 仍以主上游开头（probe 同时驱动 half-open 迁移）。
    // - 主上游 open：备用按健康分排序，取首个非 open 上游为首选。
    // - 全部 open：忽略熔断按原顺序尝试全部（熔断不是最终否决）。
    // 无 breaker（单上游或未启用）时走原顺序，零行为变化。
    // 选路拆为两步：orderTargets 只排序且不调用 probe（不占用 half-open 探测
    // 名额，供 Suggestion Mode 判定「首个实际选中上游」；但内部 isOpen 会惰性
    // 推进 open→half-open 状态机，不可当纯函数并发复用），finalizeTargets
    // 承担 probe 副作用（原行为）。
    const orderTargets = (req, target, source) => {
        const primaries = [{ target, headers: undefined, name: undefined,
            base: primaryBase }];
        const backups = failoverBases.map((f) => ({
            target: { protocol: f.address.protocol, host: f.address.host,
                port: f.address.port, path: `${f.basePath}${req.url}` },
            headers: f.headers,
            name: f.name,
            // 定向特性共用的完整 base（不含请求 path）。
            base: f.base
        }));
        const all = [...primaries, ...backups];
        const ordered = routeOpenai
            ? all.map((entry) => adaptTarget(routeOpenai, entry, source)).filter(Boolean) : all;
        if (!ordered.length) return null;
        if (!breaker || !backups.length) {
            return { ordered, primaryLabel: null, primaryOpen: false, allowed: null };
        }

        const labelOf = (e) => e.name || e.target.host;
        const [primary, ...remaining] = ordered;
        const primaryLabel = labelOf(primary);
        const healthById = new Map(
            (upstreamHealth?.getHealthSnapshot()?.upstreams ?? []).map((u) => [u.id, u])
        );

        const primaryOpen = breaker.isOpen(primaryLabel);
        let sorted;
        if (!primaryOpen) {
            sorted = [primary, ...rankBackups(remaining, healthById)];
        } else {
            const ranked = rankBackups(remaining, healthById);
            sorted = [...ranked, primary];
        }
        const openLabels = new Set(
            sorted.filter((e) => breaker.isOpen(labelOf(e))).map(labelOf)
        );
        const allowed = sorted.filter((e) => !openLabels.has(labelOf(e)));
        return {
            ordered: sorted,
            primaryLabel,
            primaryOpen,
            // 全部 open（或全被过滤）：allowed 为 null，调用方忽略熔断按原顺序
            // 尝试全部（兜底）。
            allowed: allowed.length ? allowed : null
        };
    };

    // 最终选路（有副作用：占用 half-open 探测名额），行为与拆分前完全一致。
    const finalizeTargets = ({ ordered, primaryLabel, primaryOpen, allowed }) => {
        if (!allowed) return ordered;
        const labelOf = (e) => e.name || e.target.host;
        // 首选若为 half-open 候选（冷却已过），本请求即探测请求，须先经
        // probe() 占用名额；probe 拒绝（并发探测占用）时跳过该上游。
        const head = allowed[0];
        if (!primaryOpen && labelOf(head) === primaryLabel
            && breaker.getState(primaryLabel) === 'closed') return allowed; // 仅真 closed 走快路径
        const verdict = breaker.probe(labelOf(head));
        if (verdict.allowed) return allowed;
        return allowed.slice(1).length ? allowed.slice(1) : ordered;
    };

    return http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const bodyBuffer = Buffer.concat(chunks);
            const target = resolveUpstream(req.url, baseUrlEnv);
            const isClaudeCode = isClaudeCodeUserAgent(req.headers['user-agent']);
            const requestStartedAt = new Date();

            // Request-side history strip (CC UA only).
            let body = bodyBuffer;
            // parsedBody = 可解析且 Effort 覆写启用时的解析对象（按档位序列化的源），
            // 为 null（未启用 / 非 JSON）时走单体路径，与既有行为逐字节一致。
            let parsedBody = null;
            let source = null;
            if (isClaudeCode && bodyBuffer.length) {
                try {
                    const parsed = JSON.parse(bodyBuffer.toString('utf8'));
                    // Suggestion Mode 预筛后的捕获：非建议请求对覆写前的原始
                    // system 捕获（先捕获后覆写、与开关状态无关——覆写开启期
                    // 间继续捕获原始值，保证 CC 默认提示词变化时捕获文件仍能
                    // 更新且不被自定义 prompt 污染）。捕获全程静默容错，不影响
                    // 转发。复用本次 JSON.parse，不额外解析。
                    if (systemPromptCapture && !bodyBuffer.includes(SUGGESTION_MARKER)
                        && !isSuggestionModeRequest(parsed)) {
                        systemPromptCapture.capture(parsed.system);
                    }
                    if (Array.isArray(parsed?.messages)) {
                        parsed.messages = stripThinkingTextHistory(parsed.messages);
                        body = Buffer.from(JSON.stringify(parsed), 'utf8');
                    }
                    // 系统提示词覆写：enabled 且 prompt 非空且原 system 存在时，
                    // 将 system 替换为配置文本（保留原首块 cache_control）。
                    // prompt 为空或 system 缺失时按 no-op 字节透传。
                    const prompt = systemPromptOverride?.prompt;
                    if (systemPromptOverride?.enabled && typeof prompt === 'string' && prompt
                        && parsed.system !== undefined) {
                        const overridden = buildOverriddenSystem(parsed.system, prompt);
                        if (overridden !== null) {
                            parsed.system = overridden;
                            body = Buffer.from(JSON.stringify(parsed), 'utf8');
                        }
                    }
                    // 仅接受普通对象：合法 JSON 但非对象（数字 / 字符串 / 布尔 / 数组）时
                    // 类型守卫拦下，使其回到「原样透传」路径。否则 bodyForLevel 内
                    // 对原始值赋属性会在严格模式抛 TypeError，而该处不在任何 try 内，
                    // 异常将逃逸至 claude-proxy 的 uncaughtException 处理器并
                    // process.exit(1) 杀死代理。数组一并拦下：即便不抛错，
                    // JSON.stringify 也会丢弃非索引属性使覆写静默失效。
                    if (routeOpenai && req.method === 'POST' && req.url.split('?')[0] === '/v1/messages'
                        && Array.isArray(parsed?.messages) && typeof parsed.model === 'string') {
                        source = parsed;
                    }
                    if (effortOverride?.enabled
                        && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        parsedBody = parsed;
                    }
                } catch {
                    // Not JSON — forward verbatim.
                }
            }

            // Suggestion Mode 转发判定（CC UA）：先排序（不占用探测名额），
            // 再按首个实际选中上游的完整 base 解析三态策略——全局开关为基准，
            // 命中定向条目可强制转发 / 强制拦截。拦截路径直接返回结构完整的
            // 空响应，不转发上游、零 usage 统计、零 debug 日志。includes 预筛
            // 避免主对话请求双重全量 JSON.parse；全局放行且无定向列表时必然
            // 放行，跳过解析（与旧版开关的性能口径一致）。
            const targetOrder = orderTargets(req, target, source);
            if (!targetOrder) {
                adapterError(res, 400, source
                    ? 'No eligible upstream: check protocol, key, model mapping and supported message blocks'
                    : 'No native upstream for this request');
                return;
            }
            const needsSuggestionEval = !suggestionEnabled || suggestionTargets !== null;
            let suggestionPayload = null;
            if (isClaudeCode && needsSuggestionEval
                && bodyBuffer.includes(SUGGESTION_MARKER)) {
                try {
                    const parsed = JSON.parse(bodyBuffer.toString('utf8'));
                    if (isSuggestionModeRequest(parsed)) suggestionPayload = parsed;
                } catch {
                    // Not JSON — normal forwarding path.
                }
                if (suggestionPayload) {
                    const firstBase = (targetOrder.allowed?.[0] ?? targetOrder.ordered[0])?.base
                        ?? primaryBase;
                    if (!resolveSuggestionForward(firstBase)) {
                        handleSuggestionIntercept(res, suggestionPayload);
                        return;
                    }
                }
            }

            // targets 列表：排序结果 + probe 副作用（详见 orderTargets /
            // finalizeTargets）。拦截路径已在上面提前返回，不消耗 half-open 名额。
            let targets = finalizeTargets(targetOrder);
            // 复核：拦截预判依据的是「探测前候选」，而 probe 被并发占用时
            // finalizeTargets 会回退到下一个候选上游服务本请求。此时策略须按
            // 真实服务上游重判，否则 baseUrls 中对备用上游的 forward:false 会
            // 被绕过而实际转发计费（反向则误拦截）。probe() 拒绝对本请求未占用
            // 探测名额，直接返回不会泄漏；另在 allowed 为 null（单上游 / 无
            // breaker / 全 open 兜底）时条件亦成立，但两侧 base 相同、重解析
            // 结果不变，仅多一次匹配开销。
            if (suggestionPayload && targets[0] !== targetOrder.allowed?.[0]) {
                const actualBase = targets[0]?.base ?? primaryBase;
                if (!resolveSuggestionForward(actualBase)) {
                    handleSuggestionIntercept(res, suggestionPayload);
                    return;
                }
            }
            // 定向 Effort 覆写：为每个候选上游预置请求体（按该上游生效档位）。
            // 转发层按 entry 取用，failover 后新上游收到与其 base 匹配的体。
            // 未启用 / 非 JSON（parsedBody 为 null）时不附加字段（零开销），
            // 转发层回退入参 body，与既有路径逐字节一致。
            if (parsedBody !== null) {
                // 同档位的主备上游可能要求不同的字段形态，每种组合只序列化一次。
                const levelBodies = new Map();
                const bodyForLevel = (level, omitTopLevel) => {
                    const key = `${level}:${omitTopLevel}`;
                    const cached = levelBodies.get(key);
                    if (cached) return cached;
                    const built = Buffer.from(JSON.stringify({
                        ...parsedBody,
                        output_config: { ...parsedBody.output_config, effort: level },
                        effort: omitTopLevel ? undefined : level
                    }), 'utf8');
                    levelBodies.set(key, built);
                    return built;
                };
                const globalLevel = effortOverride.level;
                targets = targets.map((entry) => {
                    if (entry.adapter) return entry;
                    // 三态：undefined 未命中 / null 命中但未指定档位 → 回退全局
                    // level（与 Suggestion Mode「未命中继承全局」一致）；档位值 →
                    // 该档位。空列表（effortTargets 为 null）→ 全局 level。
                    // 终态恒为某个档位，不再保留 CC 本地档位。
                    const resolved = effortTargets === null
                        ? globalLevel
                        : resolveBaseUrlTargetValue(entry.base, effortTargets);
                    const omitTopLevel = omitTopLevelTargets !== null
                        && resolveBaseUrlTargetValue(entry.base, omitTopLevelTargets) === true;
                    return { ...entry, body: bodyForLevel(resolved ?? globalLevel, omitTopLevel) };
                });
            }

            // 采样防重：sampled 标志覆盖成功收尾与连接错误回调；ttfbAt 由
            // 响应回调写入（上游响应头到达，含 failover 重试耗时，即用户
            // 感知的首字节口径），连接失败路径保持 0（无真实 TTFB）。
            let sampled = false;
            let ttfbAt = 0;
            // 上游健康埋点：activeUpstreamId 跟随故障转移切换（onFailover 更新），
            // 响应头到达 / 失败回调据此归属统计。初始值取选路结果首项的 label
            // （与 onFailover 的 to 口径一致）——熔断重排时首个实际上游可能是
            // 备用，固定用主上游 host 会把成败误记到未被请求的上游。
            let activeUpstreamId = targets[0]
                ? (targets[0].name || targets[0].target.host)
                : target.host;
            // 定向缩放：实际命中上游的完整 base。初始值取选路结果首项——
            // 熔断 open / half-open 探测被拒时首个实际上游可能是备用，
            // 此时不产生 onFailover 事件，不能固定用主上游 base。响应头到达
            // 时 failover 已终结，respond 内据此判定即最终上游。
            let activeUpstreamBase = targets[0]?.base ?? primaryBase;
            // 熔断器同请求内去重：同一上游的多次重试失败只记一次（连续失败
            // 计数按「请求」为单位，不按重试尝试次数）。
            const probedThisRequest = new Set();
            const recordUpstreamHealth = (ok, ttftMs = null, { connectionLevel = false, breakerCount = true } = {}) => {
                if (ok) {
                    // 成功即清零该上游熔断计数（half-open 探测成功 → closed）。
                    // breakerCount=false：FAILOVER 状态码（429/5xx）路径——响应头
                    // 到达记健康样本成功，但对熔断器记败（下方 statusCodeFails），
                    // 不先 recordSuccess 清零、否则连续失败计数无法累积。
                    if (breakerCount) breaker?.recordSuccess(activeUpstreamId);
                    upstreamHealth?.recordRequest(activeUpstreamId, { ok: true, ttftMs });
                } else {
                    // 流中失败（connectionLevel=false）：请求已由响应头到达时的
                    // 成功样本计数，仅补记 failures，避免分母重复计数。
                    // 连接级失败（未收到响应头，recordRequest 未被调用）需补计
                    // 分母，否则 failures > requests 会令成功率为负。
                    if (!probedThisRequest.has(activeUpstreamId)) {
                        probedThisRequest.add(activeUpstreamId);
                        breaker?.recordFailure(activeUpstreamId);
                    }
                    upstreamHealth?.recordFailure(activeUpstreamId, { countRequest: connectionLevel });
                }
            };
            const recordLatency = (status) => {
                if (sampled) return;
                sampled = true;
                // 失败路径（status 0）没有真实 TTFB，ttftMs 恒为 ~0，仅 totalMs
                // 反映实际等待/失败耗时；status 0 表示该样本不计入首字节口径。
                latencyTracker.sample({
                    ttftMs: ttfbAt ? ttfbAt - requestStartedAt.getTime() : 0,
                    totalMs: Date.now() - requestStartedAt.getTime(),
                    status
                });
            };

            // 故障转移标志：onFailover 触发即代表本次请求经历过上游切换。
            let failedOverFlag = false;
            // 请求埋点收口：公共字段（头部/TTFT/故障转移）在此统一填写，
            // 各收尾路径只传差异字段，避免补字段类改动遗漏某条路径。
            const recordRequestLog = (overrides = {}) => {
                requestLog?.record({
                    upstreamId: activeUpstreamId,
                    baseUrl: activeUpstreamBase,
                    ttftMs: ttfbAt ? ttfbAt - requestStartedAt.getTime() : 0,
                    failedOver: failedOverFlag,
                    requestHeaders: req.headers,
                    ...overrides
                });
            };
            forwardRequestWithRetry(req, body, targets, (upstreamRes, _body, entry) => {
                const contentType = upstreamRes.headers['content-type'] || '';
                const responseIsSse = contentType.includes('text/event-stream');
                // 定向缩放：本请求最终命中上游的生效比例。未命中条目 / 命中但
                // 条目未指定 ratio / 未配置列表 → 全局 usageScaleRatio；命中且
                // 带 ratio → 该条目比例。全局 usageScaleRatio 为 null
                //（关闭 / 非法）时恒为 null 不透传。
                let effectiveScaleRatio = null;
                if (usageScaleRatio !== null) {
                    const perEntryScaleValue = scaleTargetEntries === null
                        ? null
                        : resolveBaseUrlTargetValue(activeUpstreamBase, scaleTargetEntries);
                    // ?? 同时覆盖 undefined（未命中）与 null（命中未指定）。
                    effectiveScaleRatio = perEntryScaleValue ?? usageScaleRatio;
                }
                const logStream = dbg.requestStart(req, bodyBuffer);
                // 熔断记败（onProbe）：触发了故障转移的状态码（429/5xx）视为
                // 该上游失败；未触发转移的状态码（含 4xx 与最终错误响应）视为
                // 该上游本身可达（连接面健康），记成功。
                const statusCodeFails = FAILOVER_STATUS.has(upstreamRes.statusCode);
                ttfbAt = Date.now();
                // 响应头到达即记成功样本（含最终返回 4xx/5xx 的上游——该上游
                // 本身可达，连接面是健康的）。
                recordUpstreamHealth(true, ttfbAt - requestStartedAt.getTime(),
                    { breakerCount: !statusCodeFails });
                // 触发故障转移的状态码（429/5xx）对熔断器记败：主上游连续
                // 429/5xx 达阈值后熔断（onProbe 已覆盖切换路径，此处覆盖末位
                // 上游的最终错误响应——该请求无成功交付）。非 FAILOVER 状态码
                // 视为该上游连接面健康，记成功。
                if (statusCodeFails && !probedThisRequest.has(activeUpstreamId)) {
                    probedThisRequest.add(activeUpstreamId);
                    breaker?.recordFailure(activeUpstreamId);
                }

                if (entry.adapter) {
                    void replyOpenai(upstreamRes, res, entry.adapter, source, effectiveScaleRatio)
                        .then((result) => {
                            try {
                                if (result?.usage) usage?.record(result.usage, result.model);
                                recordLatency(upstreamRes.statusCode);
                                recordRequestLog({ statusCode: upstreamRes.statusCode, model: result?.model });
                                dbg.requestEnd(logStream, upstreamRes.statusCode, requestStartedAt);
                            } catch (err) {
                                // 记账异常不得回退为上游失败样本：响应已成功生成。
                                logger.warn('[cc-proxy] adapter bookkeeping failed:', err?.message);
                            }
                        }, (err) => {
                            logger.warn('[cc-proxy] OpenAI adapter failed:', err?.message);
                            if (!res.destroyed) recordUpstreamHealth(false);
                            adapterError(res, 502, 'Invalid or interrupted OpenAI response');
                            recordLatency(0);
                            recordRequestLog({ statusCode: null });
                            dbg.requestEnd(logStream, 502, requestStartedAt);
                        });
                    return;
                }

                // Non-CC clients: everything verbatim.
                if (!isClaudeCode) {
                    res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
                    upstreamRes.pipe(res);
                    // 收尾覆盖正常结束 / 上游错误 / 客户端断开三条路径，
                    // 防止日志写流未关闭导致 fd 泄漏（requestEnd 幂等）。
                    // 非 CC UA 为原样透传路径，不参与延迟统计（提案范围外）。
                    const finishLog = () => dbg.requestEnd(logStream, upstreamRes.statusCode, requestStartedAt);
                    upstreamRes.on('end', finishLog);
                    res.on('close', finishLog);
                    recordRequestLog({ statusCode: upstreamRes.statusCode });
                    return;
                }

                // CC client + non-SSE response: buffer, then rewrite thinking
                // blocks if the body is a message JSON (others pass through).
                if (!responseIsSse) {
                    const bodyChunks = [];
                    upstreamRes.on('data', (c) => bodyChunks.push(c));
                    // 失败路径也采样（status 0 = 无有效响应哨兵），避免失败请求
                    // 从统计中静默消失导致 p50/p95 偏乐观。
                    upstreamRes.on('error', () => {
                        recordLatency(0);
                        recordUpstreamHealth(false);
                        // 流中失败：响应头已到达并计过成功样本，仅补记元数据。
                        recordRequestLog({
                            statusCode: null,
                            responseHeaders: upstreamRes.headers
                        });
                        if (!res.headersSent) res.end();
                    });
                    upstreamRes.on('end', () => {
                        const { body: out, usage: respUsage, model: parsedModel,
                            thinkingRewritten } = transformNonStreamingResponse(
                            Buffer.concat(bodyChunks),
                            thinkingAsText,
                            effectiveScaleRatio
                        );
                        const headers = { ...upstreamRes.headers };
                        // Body is re-framed: drop the upstream chunked framing,
                        // otherwise content-length conflicts with it.
                        delete headers['transfer-encoding'];
                        headers['content-length'] = Buffer.byteLength(out);
                        res.writeHead(upstreamRes.statusCode, headers);
                        res.end(out);
                        if (usage) usage.record(respUsage, parsedModel);
                        recordLatency(upstreamRes.statusCode);
                        recordRequestLog({
                            model: parsedModel,
                            statusCode: upstreamRes.statusCode,
                            thinkingRewritten,
                            responseHeaders: upstreamRes.headers
                        });
                        dbg.requestEnd(logStream, upstreamRes.statusCode, requestStartedAt);
                    });
                    return;
                }

                // CC client + SSE: rewrite thinking blocks to text.
                const headers = { ...upstreamRes.headers };
                delete headers['content-length'];
                res.writeHead(upstreamRes.statusCode, headers);

                const events = createEventIterator(upstreamRes);
                // thinking 改写信号：原始 thinking content_block_start 在
                // transformThinkingAsTextEvents 内部被吞掉改写，须由其经
                // onThinkingSeen 回调上报（输出流中只有惰性 text 块，探测不到）。
                let thinkingSeen = false;
                void (async () => {
                    try {
                        const collected = [];
                        // 计时锚点：请求到达代理的时刻，把网关侧缓冲也计入思考时长。
                        for await (const event of transformThinkingAsTextEvents(events, {
                            thinkingAsText,
                            startedAtMs: requestStartedAt.getTime(),
                            onThinkingSeen: () => {
                                thinkingSeen = true;
                            }
                        })) {
                            // message_start 无条件收集：请求埋点的 model 提取
                            // 依赖它，不随 usage 开关缺席而丢失。内部 usage 统计
                            // 始终收集缩放前事件，展示缩放仅作用于写向客户端的
                            // 输出流。
                            if (event.type === 'message_start') collected.push(event);
                            if (usage || logStream) {
                                if (event.type === 'message_delta') collected.push(event);
                                dbg.recordEvent(logStream, event);
                            }
                            await writeEvent(res, effectiveScaleRatio === null
                                ? event
                                : scaleUsageInEvent(event, effectiveScaleRatio));
                        }
                        res.end();
                        if (usage) {
                            usage.record(
                                extractUsageFromResponseEvents(collected),
                                extractModelFromResponseEvents(collected)
                            );
                        }
                        recordLatency(upstreamRes.statusCode);
                        recordRequestLog({
                            model: extractModelFromResponseEvents(collected),
                            statusCode: upstreamRes.statusCode,
                            thinkingRewritten: thinkingAsText && thinkingSeen,
                            responseHeaders: upstreamRes.headers
                        });
                        dbg.requestEnd(logStream, upstreamRes.statusCode, requestStartedAt);
                    } catch (err) {
                        logger.error('[cc-proxy] stream transform failed:', err.message);
                        // 先捕获客户端状态再 end()：end() 后 writableEnded 恒为
                        // true，事后判断永不可达。
                        const clientGone = res.destroyed || res.writableEnded;
                        res.end();
                        // 流已失败，状态码不再可信，记 0 哨兵而非上游 200。
                        recordLatency(0);
                        // 客户端主动断开（Ctrl+C/断连）不是上游故障，不计失败。
                        if (!clientGone) recordUpstreamHealth(false);
                        recordRequestLog({
                            statusCode: null,
                            responseHeaders: upstreamRes.headers
                        });
                        dbg.requestEnd(logStream, `error: ${err.message}`, requestStartedAt);
                    }
                })();
            }, (err) => {
                logger.error('[cc-proxy] upstream error:', err.message);
                // 连接级失败（未收到上游响应）计入失败样本（含分母补计）。
                recordUpstreamHealth(false, null, { connectionLevel: true });
                recordRequestLog({ statusCode: null, ttftMs: 0 });
                // 连接级失败（未收到上游响应）也落盘：排查网关兼容性最需要这段。
                const logStream = dbg.requestStart(req, bodyBuffer);
                dbg.requestEnd(logStream, `upstream error: ${err.message}`, requestStartedAt);
                // 连接失败同样计入延迟统计（status 0 = 无有效响应哨兵）。
                recordLatency(0);
                if (res.headersSent) { res.end(); return; }
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    type: 'error',
                    error: { type: 'api_error', message: `upstream request failed: ${err.message}` }
                }));
            }, {
                clientResponse: res,
                isClientGone: () => res.destroyed || res.writableEnded,
                // 故障转移埋点：切换事件（时间+原因）入环形缓冲，后续样本归属新上游。
                onFailover: (from, to, reason, toEntry) => {
                    failedOverFlag = true;
                    // 定向归属：第 4 参数为切换目标 entry（含完整 base）。
                    // 先于 upstreamHealth 早退更新，确保未注入健康统计时
                    // 缩放判定仍跟随实际命中上游。
                    if (toEntry?.base) activeUpstreamBase = toEntry.base;
                    activeUpstreamId = to;
                    upstreamHealth?.recordFailover(from, to, reason);
                },
                // 熔断记败：请求从 from 切走（onFailover 前触发）。同一上游同一
                // 请求内只记一次，防止同上游重试路径多次累加。
                onProbe: (from) => {
                    if (probedThisRequest.has(from)) return;
                    probedThisRequest.add(from);
                    breaker?.recordFailure(from);
                }
            });
        });
    });
}
