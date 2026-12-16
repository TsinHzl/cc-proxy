// 持久化配置：~/.cc-proxy/config.json（路径可注入，测试用临时目录）。
// 容错策略：文件缺失/损坏/字段非法一律回退默认值，绝不抛出。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { normalizeBaseUrl } from './base-url-match.js';

export const DEFAULT_CONFIG = Object.freeze({
    thinkingWindow: { enabled: false, lines: 10 },
    // Suggestion Mode 转发策略：enabled 为全局开关（false（默认）拦截 CC 输入建议
    // 请求并返回空响应，true 时正常转发上游，产生额外计费）；baseUrls 为定向列表
    // （默认 [] = 全量按全局开关）：条目为字符串（继承全局）或
    // { url, forward?, label? }，forward=true 强制转发、false 强制拦截（对全局
    // 开关做反向覆盖）。
    forwardSuggestionMode: { enabled: false, baseUrls: [] },
    // 默认保持现有 thinking → text 展示；false 时恢复 CC 原生 thinking 块。
    thinkingAsText: true,
    openaiAdapter: { enabled: false, baseUrls: [] },
    // Effort 覆写：开启时统一将 CC 请求体中的 effort 档位改写为 level，
    // 无论 CC 本地设置是什么。默认开启且为 high。
    // baseUrls 决定上游档位，未命中时使用全局 level。
    // omitTopLevelBaseUrls 仅对命中的上游省略顶层 effort，默认不省略。
    effortOverride: { enabled: true, level: 'high', baseUrls: [], omitTopLevelBaseUrls: [] },
    // 系统提示词覆写：开启且 prompt 非空时统一将 CC 请求体的 system 字段
    // 替换为配置文本。默认关闭；prompt 为空时覆写按 no-op 处理。
    systemPromptOverride: { enabled: false, prompt: '' },
    // 用量展示缩放：开启后按 ratio 缩放返回客户端的 usage input 类字段
    // （output 不缩放），控制 Ctx% 显示与 auto-compact 触发时机。默认关闭
    // （上游是多少就是多少）；ratio 有限数 (0, 10]，非法回退 1.0。
    // baseUrls 为定向列表（默认 [] = 全量缩放）：非空时仅命中完整 base
    // URL 的上游缩放，未命中 1:1 透传。
    usageScale: { enabled: false, ratio: 1.0, baseUrls: [] },
    // 用量告警阈值：当日 tokens 超过 dailyTokens 时 CLI 启动提示 + 设置页红点。
    // 0 表示未配置（不告警）。dailyCost 为费用预算（美元，> 0 有效，0 = 未配置）。
    alerts: { dailyTokens: 0, dailyCost: 0 },
    // 分级告警阈值（比值语义）：warnThreshold（预警，默认 0.8）/ limitThreshold
    // （超限，默认 1.0）。校验 0 < warn < limit ≤ 1，非法整体回退默认。
    usageAlert: { warnThreshold: 0.8, limitThreshold: 1.0 },
    // 模型定价覆盖（每百万 token 美元）：models.<model>.pricing =
    // { input, output, cacheRead, cacheCreation }，未收录模型不显示费用。
    models: {},
    // 备用上游数组（多上游故障转移）：每项 { name, baseUrl, headers? }，
    // 主上游重试耗尽后依次切换；空数组表示未配置（单上游，行为与现状一致）。
    upstreams: []
});

const MIN_LINES = 1;
const MAX_LINES = 100;
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']);
// 自定义系统提示词上限：与 thinking-text.js 的 MAX_THINKING_TEXT_BLOCK_BYTES 对齐。
const MAX_PROMPT_BYTES = 256 * 1024;
// 目标上游备注上限（字符数）：备注仅用于人工识别厂商 / 用途，不参与转发，
// 超长或非字符串时丢弃该字段（保留 URL 条目本身，与逐字段宽容策略一致）。
const MAX_TARGET_LABEL_LENGTH = 80;

// 供 settings-cli 显示与 e2e 断言的默认落盘路径。
export function defaultConfigPath() {
    return path.join(os.homedir(), '.cc-proxy', 'config.json');
}

// 单值 base URL 校验：trim 非空 + `new URL` 可解析 + http/https 协议；
// 合法返回 trim 后的字符串，非法返回 null。usageScale / effortOverride 共用。
function cleanBaseUrl(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    try {
        const u = new URL(text);
        return u.protocol === 'http:' || u.protocol === 'https:' ? text : null;
    } catch {
        return null;
    }
}

const OPENAI_FIELDS = new Set(['url', 'protocol', 'apiKeyEnv', 'modelMap', 'defaultModel']);

function validModelId(value) {
    return typeof value === 'string' && value.length > 0 && !/[\s=\x00-\x1f]/.test(value);
}

function validOpenaiRule(item, keys) {
    if (item.protocol === 'anthropic') return Object.keys(item).length === 2;
    if (!['chat', 'responses'].includes(item.protocol)
        || Object.keys(item).some((key) => !OPENAI_FIELDS.has(key))) return false;
    if (typeof item.apiKeyEnv !== 'string' || !/^CC_PROXY_OPENAI_KEY_[A-Z0-9_]+$/.test(item.apiKeyEnv)
        || keys.has(item.apiKeyEnv)) return false;
    const map = item.modelMap === undefined ? {} : item.modelMap;
    return map !== null && typeof map === 'object' && !Array.isArray(map)
        && Object.entries(map).every(([from, to]) => validModelId(from) && validModelId(to))
        && (item.defaultModel === undefined || validModelId(item.defaultModel));
}

// API 严格拒绝整组非法规则；手改配置时保留已标记地址，但禁用损坏的绑定。
export function parseOpenaiTargets(items, strict = true) {
    if (!Array.isArray(items)) return strict ? null : [];
    const targets = [];
    const bases = new Set();
    const keys = new Set();
    for (const item of items) {
        const url = cleanBaseUrl(item?.url);
        const base = normalizeBaseUrl(url);
        if (!base || bases.has(base)) {
            if (strict) return null;
            continue;
        }
        const parsed = new URL(url);
        const valid = !parsed.username && !parsed.password && !/[?#]/.test(url)
            && !/\/(?:chat\/completions|responses|messages)$/.test(base)
            && validOpenaiRule(item, keys);
        if (!valid) {
            if (strict) return null;
            if (item.protocol === 'anthropic') {
                // 原生直通声明即使规则损坏也保持原生语义。
                targets.push({ url: base, protocol: 'anthropic' });
            } else {
                const protocol = item.protocol === 'responses' ? 'responses' : 'chat';
                targets.push({ url: base, protocol, apiKeyEnv: '', modelMap: {} });
            }
        } else if (item.protocol === 'anthropic') {
            targets.push({ url, protocol: item.protocol });
        } else {
            keys.add(item.apiKeyEnv);
            targets.push({ ...item, url, modelMap: item.modelMap ?? {} });
        }
        bases.add(base);
    }
    return targets;
}

// 纯字符串 URL 列表：丢弃非法项，按规范化地址去重并保留首项。
function cleanBaseUrls(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const clean = [];
    for (const entry of input) {
        const value = cleanBaseUrl(entry);
        const key = normalizeBaseUrl(value);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        clean.push(value);
    }
    return clean;
}

// 条目备注归一：trim 后非空、长度不超上限的字符串；其余（非字符串 / 空 /
// 超长）返回 null，由调用方决定「丢弃该字段」而非丢弃整条 URL。
function cleanTargetLabel(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > MAX_TARGET_LABEL_LENGTH) return null;
    return text;
}

// usageScale.baseUrls 逐项校验，条目为混合形态（与 cleanEffortTargets 完全同构，
// 仅「值」为数值比例 ratio 而非档位）：
// - 字符串且 URL 合法 → 保留字符串（语义：继承全局 ratio）
// - 对象且 url 合法 → ratio 为有限数 ∈ (0,10] 时保留 ratio，label 合法时保留
//   label；两者都缺失 / 非法则归一为纯字符串（「未指定比例且无备注」只有字符串
//   一种存储表达）
// - 其余（非字符串非对象、url 非法）逐项丢弃；非数组归一为空列表
// - 去重：以 normalizeBaseUrl 规范串判重，已出现过的一律跳过并保留首次出现的
//   形态、比例与备注（与 cleanEffortTargets 同口径，跨形态判重）。
function cleanScaleTargets(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const clean = [];
    for (const entry of input) {
        const isObject = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
        const url = cleanBaseUrl(isObject ? entry.url : entry);
        if (url === null) continue;
        const key = normalizeBaseUrl(url);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        const extra = {};
        if (isObject && isValidScaleRatio(entry.ratio)) extra.ratio = entry.ratio;
        const label = isObject ? cleanTargetLabel(entry.label) : null;
        if (label !== null) extra.label = label;
        clean.push(Object.keys(extra).length ? { url, ...extra } : url);
    }
    return clean;
}

// 数值比例校验：有限数且 ∈ (0,10]（与 usageScale.ratio 全局值同值域）。
function isValidScaleRatio(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 10;
}

// effortOverride.baseUrls 逐项校验，条目为混合形态：
// - 字符串且 URL 合法 → 保留字符串（语义：继承全局档位、无备注）
// - 对象且 url 合法 → level ∈ EFFORT_LEVELS 时保留 level，label 合法时保留
//   label；两者都缺失 / 非法则归一为纯字符串（「未指定档位且无备注」只有字符串
//   一种存储表达）
// - 其余（非字符串非对象、url 非法）逐项丢弃；非数组归一为空列表
// - 去重：以 normalizeBaseUrl 规范串判重，已出现过的一律跳过并保留首次出现的
//   形态、档位与备注（故 "https://a.com" 与 "https://a.com/"、以及字符串与对象
//   形态指向同一 URL 均判为重复）——否则路径长度相同时，排序稳定性会成为隐式的
//   档位胜出规则。
function cleanEffortTargets(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const clean = [];
    for (const entry of input) {
        const isObject = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
        const url = cleanBaseUrl(isObject ? entry.url : entry);
        if (url === null) continue;
        const key = normalizeBaseUrl(url);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        const extra = {};
        if (isObject && EFFORT_LEVELS.has(entry.level)) extra.level = entry.level;
        const label = isObject ? cleanTargetLabel(entry.label) : null;
        if (label !== null) extra.label = label;
        clean.push(Object.keys(extra).length ? { url, ...extra } : url);
    }
    return clean;
}

// forwardSuggestionMode.baseUrls 逐项校验，条目为混合形态（与 cleanEffortTargets
// 同构，值键为布尔 forward）：
// - 字符串且 URL 合法 → 保留字符串（语义：继承全局开关、无备注）
// - 对象且 url 合法 → forward 为布尔时保留，label 合法时保留 label；两者都
//   缺失 / 非法则归一为纯字符串（「未指定策略且无备注」只有字符串一种存储表达）
// - 其余（非字符串非对象、url 非法）逐项丢弃；非数组归一为空列表
// - 去重：以 normalizeBaseUrl 规范串判重，保留首次出现的形态与值
function cleanSuggestionTargets(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const clean = [];
    for (const entry of input) {
        const isObject = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
        const url = cleanBaseUrl(isObject ? entry.url : entry);
        if (url === null) continue;
        const key = normalizeBaseUrl(url);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        const extra = {};
        if (isObject && typeof entry.forward === 'boolean') extra.forward = entry.forward;
        const label = isObject ? cleanTargetLabel(entry.label) : null;
        if (label !== null) extra.label = label;
        clean.push(Object.keys(extra).length ? { url, ...extra } : url);
    }
    return clean;
}

// 行数非法（非整数、<1 或 >100）回退默认 10；thinkingWindow.enabled 非布尔回退
// false；forwardSuggestionMode 兼容旧布尔（仅映射 enabled）
// 与对象形态（enabled 非布尔回退 false，baseUrls 走 cleanSuggestionTargets），
// effortOverride.enabled 非布尔回退 true，
// level 非枚举回退 'high'（出厂默认语义，方向与 thinkingWindow 相反）；
// effortOverride.baseUrls 走 cleanEffortTargets（混合形态 + 规范串去重），
// usageScale.baseUrls 走 cleanScaleTargets（混合形态 + 规范串去重），三者非法项均丢弃；
// 条目的 label（备注）非字符串 / 空 / 超长时仅丢弃该字段，不丢 URL 条目；
// systemPromptOverride.enabled 非布尔回退 false，prompt 非字符串或超 256KB 回退 ''。
function normalizeConfig(raw) {
    const config = {
        thinkingWindow: { ...DEFAULT_CONFIG.thinkingWindow },
        forwardSuggestionMode: { ...DEFAULT_CONFIG.forwardSuggestionMode },
        thinkingAsText: DEFAULT_CONFIG.thinkingAsText,
        openaiAdapter: { enabled: false, baseUrls: [] },
        effortOverride: { ...DEFAULT_CONFIG.effortOverride },
        systemPromptOverride: { ...DEFAULT_CONFIG.systemPromptOverride },
        usageScale: { ...DEFAULT_CONFIG.usageScale },
        alerts: { ...DEFAULT_CONFIG.alerts },
        usageAlert: { ...DEFAULT_CONFIG.usageAlert },
        models: {},
        upstreams: []
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return config;
    config.openaiAdapter = {
        enabled: raw.openaiAdapter?.enabled === true,
        baseUrls: parseOpenaiTargets(raw.openaiAdapter?.baseUrls, false)
    };
    const tw = raw.thinkingWindow;
    if (tw && typeof tw === 'object' && !Array.isArray(tw)) {
        if (typeof tw.enabled === 'boolean') config.thinkingWindow.enabled = tw.enabled;
        if (Number.isInteger(tw.lines) && tw.lines >= MIN_LINES && tw.lines <= MAX_LINES) {
            config.thinkingWindow.lines = tw.lines;
        }
    }
    const eo = raw.effortOverride;
    if (eo && typeof eo === 'object' && !Array.isArray(eo)) {
        if (typeof eo.enabled === 'boolean') config.effortOverride.enabled = eo.enabled;
        if (EFFORT_LEVELS.has(eo.level)) config.effortOverride.level = eo.level;
        config.effortOverride.baseUrls = cleanEffortTargets(eo.baseUrls);
        config.effortOverride.omitTopLevelBaseUrls = cleanBaseUrls(eo.omitTopLevelBaseUrls);
    }
    const spo = raw.systemPromptOverride;
    if (spo && typeof spo === 'object' && !Array.isArray(spo)) {
        if (typeof spo.enabled === 'boolean') config.systemPromptOverride.enabled = spo.enabled;
        if (typeof spo.prompt === 'string'
            && Buffer.byteLength(spo.prompt, 'utf8') <= MAX_PROMPT_BYTES) {
            config.systemPromptOverride.prompt = spo.prompt;
        }
    }
    const us = raw.usageScale;
    if (us && typeof us === 'object' && !Array.isArray(us)) {
        if (typeof us.enabled === 'boolean') config.usageScale.enabled = us.enabled;
        if (typeof us.ratio === 'number' && Number.isFinite(us.ratio)
            && us.ratio > 0 && us.ratio <= 10) {
            config.usageScale.ratio = us.ratio;
        }
        // 定向列表：纯字符串形态（唯一形态，不携带比例），逐项校验。
        config.usageScale.baseUrls = cleanScaleTargets(us.baseUrls);
    }
    const fsm = raw.forwardSuggestionMode;
    if (typeof fsm === 'boolean') {
        // 旧格式迁移：布尔仅映射 enabled，列表为空（语义与旧版完全一致）。
        config.forwardSuggestionMode.enabled = fsm;
    } else if (fsm && typeof fsm === 'object' && !Array.isArray(fsm)) {
        if (typeof fsm.enabled === 'boolean') config.forwardSuggestionMode.enabled = fsm.enabled;
        config.forwardSuggestionMode.baseUrls = cleanSuggestionTargets(fsm.baseUrls);
    }
    if (typeof raw.thinkingAsText === 'boolean') {
        config.thinkingAsText = raw.thinkingAsText;
    }
    const alerts = raw.alerts;
    if (alerts && typeof alerts === 'object' && !Array.isArray(alerts)) {
        // 非负整数才接受（0 = 未配置告警；tokens 计数本身为整数，小数视为非法），
        // 并加上界 1e12 防御异常超大值导致展示溢出。
        if (Number.isSafeInteger(alerts.dailyTokens) && alerts.dailyTokens >= 0
            && alerts.dailyTokens <= 1e12) {
            config.alerts.dailyTokens = alerts.dailyTokens;
        }
        // 费用预算：正有限数接受，其余（含 0/负数/非数值）回退 0（未配置）。
        if (typeof alerts.dailyCost === 'number' && Number.isFinite(alerts.dailyCost)
            && alerts.dailyCost > 0) {
            config.alerts.dailyCost = alerts.dailyCost;
        }
    }
    const usageAlert = raw.usageAlert;
    if (usageAlert && typeof usageAlert === 'object' && !Array.isArray(usageAlert)) {
        // 比值语义：0 < warn < limit ≤ 1，任一非法或关系不满足则整体回退默认。
        const warn = usageAlert.warnThreshold;
        const limit = usageAlert.limitThreshold;
        if (Number.isFinite(warn) && Number.isFinite(limit)
            && warn > 0 && limit > 0 && warn < limit && limit <= 1) {
            config.usageAlert = { warnThreshold: warn, limitThreshold: limit };
        }
    }
    const models = raw.models;
    if (models && typeof models === 'object' && !Array.isArray(models)) {
        // null 原型容器：模型名来自用户配置字符串，防 "__proto__" 等危险键。
        const pricingByModel = Object.create(null);
        for (const [model, entry] of Object.entries(models)) {
            if (typeof model !== 'string' || !model) continue;
            const pricing = entry?.pricing ?? entry;
            if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) continue;
            const clean = {};
            for (const key of ['input', 'output', 'cacheRead', 'cacheCreation']) {
                const v = pricing[key];
                if (typeof v === 'number' && Number.isFinite(v) && v >= 0) clean[key] = v;
            }
            // 至少一项合法定价才收录该模型条目。
            if (Object.keys(clean).length > 0) pricingByModel[model] = clean;
        }
        if (Object.keys(pricingByModel).length > 0) {
            config.models = pricingByModel;
        }
    }
    const upstreams = raw.upstreams;
    if (Array.isArray(upstreams)) {
        const cleanUpstreams = [];
        for (const item of upstreams) {
            // 每项须为非数组对象且 baseUrl 为可解析的合法 URL，非法项整项丢弃
            // （非法 baseUrl 会让代理启动时 resolveUpstream 抛错崩溃）。
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            if (typeof item.baseUrl !== 'string' || !item.baseUrl) continue;
            let host;
            try {
                host = new URL(item.baseUrl).host;
            } catch {
                continue;
            }
            const name = (typeof item.name === 'string' && item.name) ? item.name : host;
            const clean = { name, baseUrl: item.baseUrl };
            // headers 须为字符串键值对象，非法时仅丢弃该字段，不丢整项。
            if (item.headers !== undefined) {
                const headers = item.headers;
                if (headers && typeof headers === 'object' && !Array.isArray(headers)
                    && Object.values(headers).every((v) => typeof v === 'string')) {
                    clean.headers = { ...headers };
                }
            }
            cleanUpstreams.push(clean);
        }
        config.upstreams = cleanUpstreams;
    }
    return config;
}

// envDir 可选：覆盖配置目录（CC_PROXY_CONFIG_DIR 场景），默认 ~/.cc-proxy。
export function readConfig(envDir) {
    const file = path.join(envDir || path.join(os.homedir(), '.cc-proxy'), 'config.json');
    try {
        return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
        return normalizeConfig(null);
    }
}

// 浅合并 partial 到当前配置后写回；thinkingWindow / effortOverride 为逐字段
// 合并，顶层键（forwardSuggestionMode 等）仅在 partial 提供合法值时更新，
// 未提供保留原值。
// 顶层键必须参与合并，否则会在下一次 thinkingWindow 写盘时被静默丢弃。
export function writeConfig(partial, envDir) {
    const dir = envDir || path.join(os.homedir(), '.cc-proxy');
    const file = path.join(dir, 'config.json');
    const current = readConfig(dir);
    const merged = normalizeConfig({
        openaiAdapter: { ...current.openaiAdapter, ...partial?.openaiAdapter },
        thinkingWindow: { ...current.thinkingWindow, ...partial?.thinkingWindow },
        effortOverride: { ...current.effortOverride, ...partial?.effortOverride },
        systemPromptOverride: {
            ...current.systemPromptOverride,
            ...partial?.systemPromptOverride
        },
        usageScale:
            partial?.usageScale && typeof partial.usageScale === 'object'
                && !Array.isArray(partial.usageScale)
                ? { ...current.usageScale, ...partial.usageScale }
                : current.usageScale,
        forwardSuggestionMode:
            typeof partial?.forwardSuggestionMode === 'boolean'
                // 旧式布尔 partial：仅改 enabled，保留已配置的定向列表。
                ? { ...current.forwardSuggestionMode, enabled: partial.forwardSuggestionMode }
                : partial?.forwardSuggestionMode
                    && typeof partial.forwardSuggestionMode === 'object'
                    && !Array.isArray(partial.forwardSuggestionMode)
                    ? { ...current.forwardSuggestionMode, ...partial.forwardSuggestionMode }
                    : current.forwardSuggestionMode,
        thinkingAsText:
            typeof partial?.thinkingAsText === 'boolean'
                ? partial.thinkingAsText
                : current.thinkingAsText,
        alerts:
            partial?.alerts && typeof partial.alerts === 'object' && !Array.isArray(partial.alerts)
                ? { ...current.alerts, ...partial.alerts }
                : current.alerts,
        usageAlert:
            partial?.usageAlert && typeof partial.usageAlert === 'object'
                && !Array.isArray(partial.usageAlert)
                ? { ...current.usageAlert, ...partial.usageAlert }
                : current.usageAlert,
        models:
            partial?.models && typeof partial.models === 'object' && !Array.isArray(partial.models)
                ? { ...current.models, ...partial.models }
                : current.models,
        upstreams: Array.isArray(partial?.upstreams) ? partial.upstreams : current.upstreams
    });
    fs.mkdirSync(dir, { recursive: true });
    let mode = 0o600;
    try {
        mode = fs.statSync(file).mode & 0o777;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const tempFile = path.join(dir, `.config.json.${process.pid}.${randomUUID()}.tmp`);
    try {
        fs.writeFileSync(tempFile, JSON.stringify(merged, null, 2) + '\n', {
            encoding: 'utf8',
            flag: 'wx',
            mode
        });
        // writeFileSync 的 mode 受 umask 影响（如 0666 会被 umask 022 压成 0644），
        // rename 前显式 chmod 确保保留原配置文件权限。
        fs.chmodSync(tempFile, mode);
        fs.renameSync(tempFile, file);
    } catch (error) {
        try {
            fs.rmSync(tempFile, { force: true });
        } catch {
            // 保留原始写入或 rename 错误。
        }
        throw error;
    }
    return readConfig(dir);
}
