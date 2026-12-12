import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenaiRouter } from '../src/openai-routing.js';

const rule = { url: 'https://gateway.test/api/v1/', protocol: 'chat',
    apiKeyEnv: 'CC_PROXY_OPENAI_KEY_A', modelMap: { small: 'fast' }, defaultModel: 'main' };
const env = { CC_PROXY_OPENAI_KEY_A: 'fixture' };
const entry = { base: 'https://gateway.test:443/api/v1',
    target: { path: '/api/v1/v1/messages?beta=true' }, headers: { cookie: 'old' } };

test('route: exact address, startup key snapshot, model fallback and path', () => {
    const snapshot = { ...env };
    const route = createOpenaiRouter({ enabled: true, baseUrls: [rule] }, snapshot);
    snapshot.CC_PROXY_OPENAI_KEY_A = 'changed';
    const result = route(entry, 'small');
    assert.equal(result.target.path, '/api/v1/chat/completions');
    assert.equal(result.headers.authorization, 'Bearer fixture');
    assert.equal(result.headers.cookie, undefined);
    assert.equal(result.adapter.model, 'fast');
    assert.equal(route(entry, 'other').adapter.model, 'main');
    assert.equal(route(entry, 'constructor').adapter.model, 'main');
    const child = { ...entry, base: entry.base + '/child' };
    assert.equal(route(child, 'small'), child);
    assert.equal(entry.target.path, '/api/v1/v1/messages?beta=true');
});

test('route: ineligible destinations never fall back to native credentials', () => {
    const config = { enabled: true, baseUrls: [{ ...rule, defaultModel: undefined }] };
    const route = createOpenaiRouter(config, env);
    assert.equal(route(entry, 'other'), null);
    assert.equal(route(entry, null), null);
    assert.equal(createOpenaiRouter(config, {})(entry, 'small'), null);
    assert.equal(createOpenaiRouter(config, { CC_PROXY_OPENAI_KEY_A: 'bad\nkey' })(entry, 'small'), null);
    assert.equal(createOpenaiRouter({ ...config, enabled: false }, env)(entry, 'small'), null);
    assert.equal(createOpenaiRouter({ enabled: true, baseUrls: [] }, env), null);
});

test('route: Responses preserves gateway prefix and appends version once', () => {
    for (const prefix of ['', '/api', '/api/v1']) {
        const url = 'https://gateway.test' + prefix;
        const route = createOpenaiRouter({ enabled: true,
            baseUrls: [{ ...rule, url, protocol: 'responses' }] }, env);
        const result = route({ ...entry, base: 'https://gateway.test:443' + prefix }, 'small');
        assert.equal(result.target.path, prefix ? '/api/v1/responses' : '/v1/responses');
        assert.equal(result.adapter.protocol, 'responses');
    }
});
