// request-log 测试：脱敏单元测试（含缺失头、短值边界、落盘文件无原文）+
// 使用日志存储 SQLite 优先 / JSON 回退、Base URL 精确筛选与分页、超限淘汰。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    createUsageLogStore,
    redactHeaderValue,
    redactHeaders,
    defaultUsageLogPath,
    USAGE_LOG_MAX_ENTRIES
} from '../src/request-log.js';

let sqliteModule = null;
try {
    sqliteModule = await import('node:sqlite');
} catch {
    sqliteModule = null;
}

function tmpFile(t, name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-proxy-reqlog-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, name);
}

// 固定 UTC 时钟：避免本地时区差异导致 toISOString 断言在非 UTC+8 环境失败。
const now = () => new Date('2026-10-16T10:00:00Z');

// ---------- redactHeaderValue / redactHeaders ----------

test('redactHeaderValue: 长值保留末 4 位，短值/缺失全 ***', () => {
    assert.equal(redactHeaderValue('sk-ant-abc123XYZ'), '***3XYZ');
    assert.equal(redactHeaderValue('abcde'), '***bcde');
    assert.equal(redactHeaderValue('abcd'), '***'); // 恰 4 位：全 ***
    assert.equal(redactHeaderValue('abc'), '***');
    assert.equal(redactHeaderValue(''), '***');
    assert.equal(redactHeaderValue(null), '***');
    assert.equal(redactHeaderValue(undefined), '***');
    assert.equal(redactHeaderValue(12345), '***');
});

test('redactHeaders: 敏感键脱敏、键名大小写不敏感、二次校验兜底', () => {
    const out = redactHeaders({
        Authorization: 'Bearer sk-ant-secretTOKEN',
        'x-api-key': 'sk-1234567890',
        'ANTHROPIC-API-KEY': 'k-abcdefghij',
        Cookie: 'session=longsessionvalue',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
        'Set-Cookie': ['a=1', 'b=2']
    });
    assert.deepEqual(out, {
        authorization: '***OKEN',
        'x-api-key': '***7890',
        'anthropic-api-key': '***ghij',
        cookie: '***alue',
        'proxy-authorization': '***YXNz',
        'set-cookie': '*** b=2'
    });
});

test('redactHeaders: 非敏感键仅记录白名单摘要键，其余丢弃', () => {
    const out = redactHeaders({
        'content-type': 'text/event-stream',
        'request-id': 'req_123',
        'anthropic-version': '2023-06-01',
        'user-agent': 'claude-cli/1.0', // 非白名单：丢弃
        'x-custom': 'anything'
    });
    assert.deepEqual(out, {
        'content-type': 'text/event-stream',
        'request-id': 'req_123',
        'anthropic-version': '2023-06-01'
    });
});

test('redactHeaders: null/非对象/空对象 → 空对象', () => {
    assert.deepEqual(redactHeaders(null), {});
    assert.deepEqual(redactHeaders(undefined), {});
    assert.deepEqual(redactHeaders('str'), {});
    assert.deepEqual(redactHeaders({}), {});
});

// ---------- SQLite 存储 ----------

test('usage-log: sqlite records, filters exact baseUrl and paginates', { skip: !sqliteModule }, async (t) => {
    const file = tmpFile(t, 'usage-logs.db');
    const store = await createUsageLogStore({ file, now, sqliteModule });
    t.after(() => store.close());
    assert.equal(store.mode, 'sqlite');
    assert.equal(store.maxEntries, USAGE_LOG_MAX_ENTRIES);
    assert.equal(USAGE_LOG_MAX_ENTRIES, 500000);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const baseA = 'https://a.example.com/api';
    const baseB = 'https://b.example.com/api';
    store.record({ upstreamId: 'a', baseUrl: baseA, statusCode: 200, model: 'm1',
        requestHeaders: { Authorization: 'Bearer secret-token' } });
    store.record({ upstreamId: 'b', baseUrl: baseB, statusCode: 500, model: 'm2' });
    store.record({ upstreamId: 'a', baseUrl: baseA, statusCode: 201, model: 'm3' });
    const all = store.query({ page: 1, pageSize: 2 });
    assert.equal(all.total, 3);
    assert.deepEqual(all.entries.map((e) => e.model), ['m3', 'm2']);
    assert.deepEqual(store.query({ page: 2, pageSize: 2 }).entries.map((e) => e.model), ['m1']);
    const filtered = store.query({ baseUrl: baseA, page: 1, pageSize: 50 });
    assert.equal(filtered.total, 2);
    assert.deepEqual(filtered.entries.map((e) => e.model), ['m3', 'm1']);
    assert.ok(!JSON.stringify(filtered.entries).includes('secret-token'));
    assert.deepEqual(store.listBaseUrls(), [
        'https://a.example.com:443/api', 'https://b.example.com:443/api'
    ]);
});

test('usage-log: sqlite evicts oldest beyond maxEntries', { skip: !sqliteModule }, async (t) => {
    const store = await createUsageLogStore({ file: tmpFile(t, 'usage-logs.db'), now, sqliteModule, maxEntries: 3 });
    t.after(() => store.close());
    for (let i = 1; i <= 5; i++) store.record({ upstreamId: 'u', model: `m${i}` });
    assert.equal(store.query({ pageSize: 200 }).total, 3);
    assert.deepEqual(store.query({ pageSize: 10 }).entries.map((e) => e.model), ['m5', 'm4', 'm3']);
});

// ---------- JSON 回退 ----------

test('usage-log: JSON fallback persists with 0600 and evicts oldest', async (t) => {
    const file = tmpFile(t, 'usage-logs.json');
    const store = await createUsageLogStore({ file, now, sqliteModule: null, debounceMs: 20, jsonMaxEntries: 2 });
    t.after(() => store.close());
    store.record({ upstreamId: 'u', model: 'm1', baseUrl: 'https://a.test' });
    store.record({ upstreamId: 'u', model: 'm2', baseUrl: 'https://b.test' });
    store.record({ upstreamId: 'u', model: 'm3', baseUrl: 'https://a.test' });
    assert.equal(fs.existsSync(file), false);
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const reopened = await createUsageLogStore({ file, sqliteModule: null, readOnly: true });
    t.after(() => reopened.close());
    assert.equal(reopened.query({ pageSize: 10 }).total, 2);
    assert.deepEqual(reopened.query({ baseUrl: 'https://a.test', pageSize: 10 }).entries.map((e) => e.model), ['m3']);
    assert.deepEqual(reopened.listBaseUrls(), ['https://a.test:443', 'https://b.test:443']);
});

test('usage-log: readOnly store never creates files and ignores records', async (t) => {
    const file = tmpFile(t, 'usage-logs.json');
    const store = await createUsageLogStore({ file, sqliteModule: null, readOnly: true });
    t.after(() => store.close());
    store.record({ upstreamId: 'u' });
    store.flushNow();
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(store.query({}), { entries: [], total: 0 });
});

test('usage-log: corrupt JSON falls back to empty store', async (t) => {
    const file = tmpFile(t, 'usage-logs.json');
    fs.writeFileSync(file, '{not json');
    const store = await createUsageLogStore({ file, sqliteModule: null, readOnly: true });
    t.after(() => store.close());
    assert.deepEqual(store.query({ page: 1, pageSize: 50 }), { entries: [], total: 0 });
});

test('usage-log: sqlite readOnly missing file returns empty store', { skip: !sqliteModule }, async (t) => {
    const file = tmpFile(t, 'missing-usage-logs.db');
    const store = await createUsageLogStore({ file, sqliteModule, readOnly: true });
    t.after(() => store.close());
    assert.equal(fs.existsSync(file), false);
    assert.equal(store.mode, 'sqlite');
    assert.equal(store.maxEntries, USAGE_LOG_MAX_ENTRIES);
    assert.deepEqual(store.query({}), { entries: [], total: 0 });
    assert.deepEqual(store.listBaseUrls(), []);
});

test('usage-log: readOnly sqlite falls back to JSON when DB is unreadable', { skip: !sqliteModule }, async (t) => {
    const file = tmpFile(t, 'usage-logs.db');
    const jsonFile = file.replace(/\.db$/, '.json');
    fs.writeFileSync(jsonFile, JSON.stringify({
        updatedAt: '2026-10-16T10:00:00.000Z',
        entries: [{
            time: '2026-10-16T10:00:00.000Z',
            upstream: 'fallback',
            baseUrl: 'https://a.test:443/api',
            model: 'm1',
            statusCode: 200,
            ttftMs: 12,
            thinkingRewritten: false,
            failedOver: false,
            requestHeaders: {},
            responseHeaders: {}
        }]
    }));
    // 损坏的 .db 文件：SQLite 打开失败后应回退读取同名 JSON 文件。
    fs.writeFileSync(file, 'not a sqlite database');
    const store = await createUsageLogStore({ file, sqliteModule, readOnly: true });
    t.after(() => store.close());
    assert.equal(store.mode, 'json');
    assert.equal(store.query({ baseUrl: 'https://a.test/api' }).total, 1);
});

test('usage-log: JSON close flushes pending debounced snapshot', async (t) => {
    const file = tmpFile(t, 'usage-logs.json');
    const store = await createUsageLogStore({ file, now, sqliteModule: null, debounceMs: 10000 });
    store.record({ upstreamId: 'u', model: 'm1', baseUrl: 'https://a.test' });
    store.close();
    const reopened = await createUsageLogStore({ file, sqliteModule: null, readOnly: true });
    t.after(() => reopened.close());
    assert.equal(reopened.query({ pageSize: 10 }).total, 1);
});

test('defaultUsageLogPath: ~/.cc-proxy/usage-logs.db, envDir overrides', () => {
    const home = os.homedir();
    assert.equal(defaultUsageLogPath(), path.join(home, '.cc-proxy', 'usage-logs.db'));
    assert.equal(defaultUsageLogPath('/tmp/env'), path.join('/tmp/env', 'usage-logs.db'));
});
