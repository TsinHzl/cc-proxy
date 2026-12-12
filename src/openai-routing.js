import { normalizeBaseUrl } from './base-url-match.js';

export function childEnvironment() {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
        if (/^CC_PROXY_OPENAI_KEY_/i.test(name)) delete env[name];
    }
    return env;
}

// 返回 null 表示整个会话没有 OpenAI 规则；有规则时按地址精确匹配。
export function createOpenaiRouter(config, env = process.env) {
    const rules = new Map();
    for (const rule of config?.baseUrls ?? []) {
        if (rule.protocol === 'anthropic') continue;
        const base = normalizeBaseUrl(rule.url);
        if (!base) continue;
        const key = config.enabled === true && /^CC_PROXY_OPENAI_KEY_[A-Z0-9_]+$/.test(rule.apiKeyEnv)
            ? env[rule.apiKeyEnv] : null;
        const prefix = new URL(base).pathname.replace(/\/+$/, '');
        const version = prefix.endsWith('/v1') ? prefix : prefix + '/v1';
        const path = version + (rule.protocol === 'chat' ? '/chat/completions' : '/responses');
        rules.set(base, { rule, key, path });
    }
    if (!rules.size) return null;
    // 请求模型为 null 时仅允许原生上游。命中但不可用不能变回原生。
    return (entry, requestedModel) => {
        const binding = rules.get(entry.base);
        if (!binding) return entry;
        const { rule, key, path } = binding;
        if (!requestedModel || !key || !/^[\x21-\x7e]+$/.test(key)) return null;
        const model = Object.hasOwn(rule.modelMap ?? {}, requestedModel)
            ? rule.modelMap[requestedModel] : rule.defaultModel;
        if (!model) return null;
        return {
            ...entry,
            target: { ...entry.target, path },
            adapter: { protocol: rule.protocol, model },
            headers: {
                authorization: 'Bearer ' + key,
                'content-type': 'application/json',
                'accept-encoding': 'identity'
            }
        };
    };
}
