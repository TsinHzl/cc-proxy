import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProxyServer } from '../src/proxy.js';

async function listen(t, server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, protocol, reply, options = {}) {
    const calls = [];
    const records = [];
    const url = await listen(t, http.createServer(async (req, res) => {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        calls.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
        reply(res, calls.length);
    }));
    const apiKeyEnv = 'CC_PROXY_OPENAI_KEY_PROXY_TEST_' + process.pid;
    process.env[apiKeyEnv] = 'fixture';
    t.after(() => { delete process.env[apiKeyEnv]; });
    const rule = { url: url + '/api/v1', protocol, apiKeyEnv, modelMap: { small: 'fast' } };
    const proxy = await listen(t, createProxyServer({
        baseUrlEnv: rule.url,
        openaiAdapter: { enabled: true, baseUrls: [rule] },
        effortOverride: { enabled: true, level: 'high', omitTopLevelBaseUrls: [rule.url] },
        usageScale: { enabled: true, ratio: 0.5 },
        usageTracker: { record: (...args) => records.push(args) },
        ...options
    }));
    const send = (extra = {}, path = '/v1/messages?beta=true', ua = 'claude-cli/2.1', signal) =>
        fetch(proxy + path, { method: 'POST', signal, headers: { 'user-agent': ua,
            'content-type': 'application/json', 'x-api-key': 'client', connection: 'close' },
            body: JSON.stringify({ model: 'small', max_tokens: 90,
                messages: [{ role: 'user', content: 'hello' }], ...extra }) });
    return { calls, records, send };
}

const frame = (item) => 'data: ' + JSON.stringify(item) + '\r\n\r\n';
const chat = (delta, finish_reason = null) => frame({ model: 'real', choices: [{ delta, finish_reason }] });
const events = (s) => s.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));

for (const protocol of ['chat', 'responses']) {
    test(protocol + ': JSON request and response through HTTP, no inherited headers', async (t) => {
        const { send, calls, records } = await setup(t, protocol, (res) => {
            res.end(JSON.stringify(protocol === 'chat'
                ? { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }
                : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }));
        });
        const result = await (await send()).json();
        const { url, body, headers } = calls[0];
        assert.equal(url, protocol === 'chat' ? '/api/v1/chat/completions' : '/api/v1/responses');
        assert.equal(headers.authorization, 'Bearer fixture');
        assert.equal(headers['x-api-key'], undefined);
        assert.equal(body.effort, undefined);
        assert.equal(body.output_config, undefined);
        assert.equal(body.model, 'fast');
        assert.equal(body.max_completion_tokens ?? body.max_output_tokens, 90);
        assert.equal(result.model, 'small');
        assert.equal(result.type, 'message');
        assert.equal(result.content[0].text, 'ok');
        assert.equal(records.length, 0);
    });

    test(protocol + ': streamed tool calls, UTF-8, late usage, tool results on turn two', async (t) => {
        const fns = ['a', 'b'].map((id) => ({ type: 'function_call', call_id: id,
            name: 'read', arguments: JSON.stringify({ id }) }));
        const { send, calls, records } = await setup(t, protocol, (res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const first = Buffer.from(protocol === 'chat' ? chat({ content: '中文' })
                : frame({ type: 'response.output_text.delta', delta: '中文' }));
            const cut = first.indexOf('中') + 1;
            res.write(first.subarray(0, cut));
            res.write(first.subarray(cut));
            if (protocol === 'chat') {
                res.write(chat({ tool_calls: fns.map((fn, index) => ({ index, id: fn.call_id,
                    function: { name: fn.name, arguments: '{"id":' } })) }));
                res.write(chat({ tool_calls: [1, 0].map((index) => ({ index,
                    function: { arguments: JSON.stringify(fns[index].call_id) + '}' } })) }, 'tool_calls'));
                res.write(frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 9 } }));
                res.end('data: [DONE]\r\n\r\n');
            } else {
                res.write(frame({ type: 'response.output_item.added', output_index: 1,
                    item: { ...fns[0], arguments: '' } }));
                res.write(frame({ type: 'response.function_call_arguments.delta', output_index: 1,
                    delta: fns[0].arguments }));
                res.end(frame({ type: 'response.completed', response: { status: 'completed', model: 'real',
                    output: [{ type: 'message', content: [{ type: 'output_text', text: '中文' }] }, ...fns],
                    usage: { input_tokens: 20, output_tokens: 9 } } }));
            }
        });
        const stream = events(await (await send({ stream: true })).text());
        assert.equal(stream[0].message.model, 'small');
        assert.equal(stream[2].delta.text, '中文');
        assert.equal(stream.at(-1).type, 'message_stop');
        assert.equal(stream.at(-2).usage.input_tokens, 10);
        assert.equal(stream.at(-2).delta.stop_reason, 'tool_use');
        assert.equal(records[0][0].inputTokens, 20);
        assert.equal(records[0][0].outputTokens, 9);
        assert.equal(records[0][1], 'real');
        const tools = stream.filter((e) => e.content_block?.type === 'tool_use').map((e) =>
            ({ ...e.content_block, input: JSON.parse(stream.find((d) =>
                d.index === e.index && d.delta?.type === 'input_json_delta').delta.partial_json) }));
        assert.deepEqual(tools.map((tool) => tool.input.id), ['a', 'b']);
        await (await send({ stream: true, messages: [
            { role: 'user', content: 'hello' }, { role: 'assistant', content: tools },
            { role: 'user', content: tools.map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: 'done' })) }
        ] })).text();
        const followup = calls[1].body;
        assert.deepEqual((followup.messages ?? followup.input).slice(-2).map((item) =>
            item.tool_call_id ?? item.call_id), ['a', 'b']);
    });
}

test('ineligible paths, models, unsupported blocks and non-CC never reach OpenAI', async (t) => {
    const { send, calls } = await setup(t, 'chat', (res) => res.end('{}'));
    for (const args of [[{}, '/v1/messages/count_tokens'], [{}, '/v1/models'],
        [{ model: 'unknown' }], [{}, '/v1/messages', 'other'],
        [{ messages: [{ role: 'user', content: [{ type: 'document' }] }] }]]) {
        const result = await send(...args);
        assert.equal((await result.json()).type, 'error');
        assert.equal(result.status, 400);
    }
    assert.equal(calls.length, 0);
});

test('truncated stream cannot emit a tool or normal completion', async (t) => {
    const { send } = await setup(t, 'chat', (res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(chat({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read', arguments: '{' } }] }));
    });
    const out = events(await (await send({ stream: true })).text());
    assert.equal(out.at(-1).type, 'error');
    assert.ok(!out.some((e) => e.type === 'message_stop' || e.content_block?.type === 'tool_use'));
});

test('upstream error status survives but raw body and headers do not', async (t) => {
    const { send } = await setup(t, 'responses', (res) => {
        res.writeHead(401, { 'x-private': 'fixture' });
        res.end('fixture');
    });
    const result = await send();
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('x-private'), null);
    assert.doesNotMatch(await result.text(), /fixture/);
});

for (const started of [false, true]) {
    test(`client abort closes upstream (headers sent: ${started})`, { timeout: 4000 }, async (t) => {
        const controller = new AbortController();
        let notify, finish;
        const ready = new Promise((resolve) => { notify = resolve; });
        const closed = new Promise((resolve) => { finish = resolve; });
        const { send, calls } = await setup(t, 'chat', (res) => {
            res.once('close', finish);
            if (started) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(chat({ content: 'first' }));
            }
            notify();
        });
        const pending = send({ stream: true }, undefined, undefined, controller.signal);
        await ready;
        if (started) await (await pending).body.getReader().read();
        controller.abort();
        if (!started) await assert.rejects(pending, { name: 'AbortError' });
        await closed;
        assert.equal(calls.length, 1);
    });
}

test('native → Chat → Responses switches endpoint, model, credentials and decoder', async (t) => {
    const seen = [];
    const urls = [];
    for (let i = 0; i < 3; i++) {
        urls.push(await listen(t, http.createServer(async (req, res) => {
            let data = '';
            for await (const part of req) data += part;
            seen.push([req.url, JSON.parse(data).model, req.headers.authorization, req.headers['x-api-key']]);
            if (i < 2) { res.writeHead(429); res.end(); return; }
            res.end(JSON.stringify({ status: 'completed',
                output: [{ type: 'message', content: [{ type: 'output_text', text: 'last' }] }] }));
        })));
    }
    const baseUrls = ['chat', 'responses'].map((protocol, i) => {
        const apiKeyEnv = `CC_PROXY_OPENAI_KEY_${process.pid}_${i}`;
        process.env[apiKeyEnv] = 'fixture-' + i;
        t.after(() => { delete process.env[apiKeyEnv]; });
        return { url: urls[i + 1], apiKeyEnv, protocol, modelMap: {}, defaultModel: 'm' + i };
    });
    const proxy = await listen(t, createProxyServer({ baseUrlEnv: urls[0],
        openaiAdapter: { enabled: true, baseUrls },
        failoverUpstreams: baseUrls.map((rule) => ({ baseUrl: rule.url, name: rule.protocol,
            headers: { 'x-api-key': 'must-not-leak' } })) }));
    const result = await fetch(proxy + '/v1/messages', { method: 'POST',
        headers: { 'user-agent': 'claude-cli/2', 'x-api-key': 'cc', connection: 'close' },
        body: JSON.stringify({ model: 'alias', max_tokens: 12, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal((await result.json()).content[0].text, 'last');
    assert.deepEqual(seen, [
        ['/v1/messages', 'alias', undefined, 'cc'],
        ['/v1/chat/completions', 'm0', 'Bearer fixture-0', undefined],
        ['/v1/responses', 'm1', 'Bearer fixture-1', undefined]
    ]);
});

test('disabled marked target stays excluded even when all breakers are open', async (t) => {
    let contacted = false;
    const url = await listen(t, http.createServer((req, res) => { contacted = true; res.end(); }));
    const native = await listen(t, http.createServer((req, res) => res.end('native')));
    const proxy = await listen(t, createProxyServer({ baseUrlEnv: url,
        failoverUpstreams: [{ baseUrl: native }], upstreamBreaker: { isOpen: () => true, recordSuccess() {} },
        openaiAdapter: { enabled: false, baseUrls: [{ url, protocol: 'chat', modelMap: {} }] } }));
    const result = await fetch(proxy + '/v1/messages', { method: 'POST',
        headers: { 'user-agent': 'claude-cli/2', connection: 'close' },
        body: JSON.stringify({ model: 'alias', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(await result.text(), 'native');
    assert.equal(contacted, false);
});
